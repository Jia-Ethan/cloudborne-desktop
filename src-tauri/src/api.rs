//! Client for the relay's user API (`/api/v1/...`) and model list (`/v1/models`).
//! Responses use the envelope `{ code, message, data }`; `code == 0` is success.

pub(crate) mod exports;
mod relay;

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::lang::tr;
use crate::tr_fmt;

/// Local-only admin surface settings. Never hardcoded in public builds so the
/// operator origin and access credentials stay out of distributed binaries.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminConfig {
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub cf_access_client_id: Option<String>,
    #[serde(default)]
    pub cf_access_client_secret: Option<String>,
}

impl std::fmt::Debug for AdminConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdminConfig")
            .field("origin", &self.origin)
            .field("cf_access_client_id", &self.cf_access_client_id)
            .field(
                "cf_access_client_secret",
                &self.cf_access_client_secret.as_ref().map(|_| "[redacted]"),
            )
            .finish()
    }
}

fn non_empty_trimmed(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl AdminConfig {
    #[cfg(test)]
    pub fn from_origin(origin: &str) -> Self {
        Self {
            origin: origin.trim().trim_end_matches('/').to_string(),
            cf_access_client_id: None,
            cf_access_client_secret: None,
        }
    }

    pub fn normalized(self) -> Self {
        Self {
            origin: self.origin.trim().trim_end_matches('/').to_string(),
            cf_access_client_id: non_empty_trimmed(self.cf_access_client_id.as_deref()),
            cf_access_client_secret: non_empty_trimmed(self.cf_access_client_secret.as_deref()),
        }
    }

    /// Resolves local admin settings: env overrides > local credential store >
    /// `CLOUDBORNE_ORIGIN` override (a test relay serves both). Returns an
    /// empty origin when unconfigured.
    pub fn resolve(
        stored: Option<AdminConfig>,
        env_origin: Option<&str>,
        env_cf_id: Option<&str>,
        env_cf_secret: Option<&str>,
        relay_override: Option<&str>,
    ) -> Self {
        let mut cfg = stored.unwrap_or_default().normalized();
        if let Some(o) = non_empty_trimmed(env_origin) {
            cfg.origin = o.trim_end_matches('/').to_string();
        }
        if let Some(id) = non_empty_trimmed(env_cf_id) {
            cfg.cf_access_client_id = Some(id);
        }
        if let Some(secret) = non_empty_trimmed(env_cf_secret) {
            cfg.cf_access_client_secret = Some(secret);
        }
        if cfg.origin.is_empty() {
            if let Some(o) = non_empty_trimmed(relay_override) {
                cfg.origin = o.trim_end_matches('/').to_string();
            }
        }
        cfg
    }
}

/// `CloudborneDesktop/<ver> (<os>; device=<id>)`. The relay binds desktop
/// sessions to the device ID rather than IP + User-Agent, so switching networks
/// or updating the app keeps the user signed in.
fn user_agent(device_id: &str) -> String {
    format!(
        "CloudborneDesktop/{} ({}; device={device_id})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tokens {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopGatewayToken {
    pub token: String,
    pub expires_at: String,
    pub expires_in: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PublicSettings {
    #[serde(deserialize_with = "strict_bool")]
    pub passkey_enabled: bool,
    pub totp_enabled: bool,
    pub registration_enabled: bool,
    pub promo_code_enabled: bool,
    pub payment_enabled: bool,
    pub payment_balance_disabled: bool,
    pub primary_site_url: String,
    pub balance_synced_from_primary: bool,
    pub password_managed_by_primary: bool,
    pub channel_monitor_enabled: bool,
    pub channel_monitor_mode: String,
    pub channel_monitor_default_interval_seconds: u32,
    pub model_plaza_enabled: bool,
    pub model_plaza_require_auth: bool,
    pub balance_low_notify_enabled: bool,
    pub balance_low_notify_threshold: f64,
    pub allow_user_view_error_requests: bool,
    pub hide_ccs_import_button: bool,
    pub contact_info: String,
    pub doc_url: String,
    pub icp_number: String,
    pub icp_url: String,
    pub public_security_beian_number: String,
    pub public_security_beian_url: String,
}

fn strict_bool<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<bool, D::Error> {
    Ok(Value::deserialize(d)?.as_bool().unwrap_or(false))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: i64,
    pub email: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub balance: f64,
    #[serde(default)]
    pub status: String,
    /// `admin` or `user`.
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub frozen_balance: f64,
    #[serde(default)]
    pub concurrency: i64,
    #[serde(default)]
    pub total_recharged: f64,
    #[serde(default)]
    pub rpm_limit: i64,
    #[serde(default)]
    pub is_partner: bool,
    #[serde(default)]
    pub partner_status: String,
    #[serde(default)]
    pub funding_mode: String,
    #[serde(default)]
    pub managed_by_partner: bool,
    #[serde(default)]
    pub partner_display_name: String,
    #[serde(default)]
    pub balance_notify_enabled: bool,
    #[serde(default)]
    pub balance_notify_threshold: Option<f64>,
    #[serde(default, deserialize_with = "nullable_emails")]
    pub balance_notify_extra_emails: Vec<Value>,
}

fn nullable_emails<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<Value>, D::Error> {
    Ok(Option::<Vec<Value>>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Group {
    pub id: i64,
    pub name: String,
    pub platform: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub rate_multiplier: f64,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub is_exclusive: bool,
    #[serde(default)]
    pub min_membership_tier: String,
    #[serde(default)]
    pub subscription_type: String,
    #[serde(default)]
    pub model_allowlist: Option<Value>,
    #[serde(default)]
    pub peak_rate_enabled: bool,
    #[serde(default)]
    pub peak_start: String,
    #[serde(default)]
    pub peak_end: String,
    #[serde(default)]
    pub peak_rate_multiplier: f64,
    #[serde(default)]
    pub image_rate_independent: bool,
    #[serde(default)]
    pub image_rate_multiplier: f64,
    #[serde(default)]
    pub video_rate_independent: bool,
    #[serde(default)]
    pub video_rate_multiplier: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiKey {
    pub id: i64,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub group_id: Option<i64>,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentToken {
    pub id: i64,
    pub name: String,
    pub token_prefix: String,
    pub scopes: Vec<String>,
    pub allowed_ips: Vec<String>,
    pub source: String,
    pub expires_at: Option<String>,
    pub last_used_at: Option<String>,
    pub last_used_ip: String,
    pub last_used_ua: String,
    pub revoked_at: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Serialize, Deserialize)]
pub struct CreateAgentTokenRequest {
    pub name: String,
    pub scopes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_days: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_ips: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct CreatedAgentToken {
    pub token: String,
    pub agent_token: AgentToken,
}

#[derive(Serialize, Deserialize)]
pub struct UpdateAgentTokenRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_ips: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AgentTokenAuditLog {
    pub id: i64,
    pub created_at: String,
    pub action: String,
    pub method: String,
    pub path: String,
    pub status_code: i64,
    pub latency_ms: i64,
    pub client_ip: String,
    pub user_agent: String,
    pub extra: Option<Value>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AgentTokenAuditLogPage {
    pub items: Vec<AgentTokenAuditLog>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}

const AGENT_TOKENS_PATH: &str = "/api/v1/user/agent-tokens";

/// Days of spend shown per key; matches the web console.
pub const KEY_COST_DAYS: u32 = 7;

fn key_costs_body(ids: &[i64]) -> Value {
    json!({ "api_key_ids": ids, "days": KEY_COST_DAYS })
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct KeyCost {
    #[serde(default)]
    pub today_actual_cost: f64,
    /// Last `KEY_COST_DAYS` days.
    #[serde(default)]
    pub total_actual_cost: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageKind {
    Stats,
    Snapshot,
    Records,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoginOutcome {
    Done {
        user: User,
    },
    TwoFactor {
        temp_token: String,
        email_masked: String,
    },
}

enum RawErr {
    /// HTTP 401, with the relay's error body when it sent one.
    Unauth401(Option<Envelope>),
    Other(Error),
}
use RawErr::{Other, Unauth401};

pub fn bad_credentials() -> &'static str {
    tr("邮箱或密码不正确", "Wrong email or password")
}

pub(crate) fn desktop_auth_error(reason: &str) -> Option<(&'static str, &'static str)> {
    Some(match reason {
        "PASSKEY_DISABLED" => (
            "当前中转站未开启 Passkey 登录",
            "Passkey sign-in is not enabled on this relay",
        ),
        "DESKTOP_AUTH_CODE_INVALID" => (
            "授权已失效或已过期，请重新使用 Passkey 登录",
            "Authorization expired or invalid. Please sign in with Passkey again.",
        ),
        "DESKTOP_AUTH_INVALID_REQUEST" => (
            "桌面端授权参数无效，请重试",
            "Invalid desktop authorization request. Please try again.",
        ),
        "BACKEND_MODE_ADMIN_ONLY" => (
            "当前站点仅允许管理员登录",
            "Only administrators can sign in right now",
        ),
        _ => return None,
    })
}

/// Localized wording for the relay's common auth errors; anything else is shown as sent.
fn friendly(env: &Envelope) -> String {
    if let Some((zh, en)) = env.reason.as_deref().and_then(desktop_auth_error) {
        return tr(zh, en).into();
    }
    match env.reason.as_deref() {
        Some("INVALID_CREDENTIALS") => bad_credentials().into(),
        Some("USER_NOT_ACTIVE") | Some("USER_DISABLED") => {
            tr("这个账号已被停用", "This account has been disabled").into()
        }
        Some("INVALID_TOTP_CODE") | Some("TOTP_INVALID") => {
            tr("验证码不正确", "That code is not correct").into()
        }
        Some("REDEEM_CODE_NOT_FOUND") => tr(
            "兑换码不存在，请检查后重试",
            "That code does not exist. Check it and try again.",
        )
        .into(),
        Some("REDEEM_CODE_USED") => {
            tr("这个兑换码已经用过了", "That code has already been used").into()
        }
        Some("REDEEM_CODE_EXPIRED") => tr("这个兑换码已过期", "That code has expired").into(),
        Some("REDEEM_RATE_LIMITED") => tr(
            "尝试次数太多，请稍后再试",
            "Too many attempts. Try again later.",
        )
        .into(),
        Some("REDEEM_CODE_LOCKED") => tr(
            "这个兑换码正在处理，请稍后再试",
            "That code is being processed. Try again in a moment.",
        )
        .into(),
        Some("REDEEM_CODE_UNSUPPORTED_TYPE") => {
            tr("这个兑换码不能在这里使用", "That code cannot be used here").into()
        }
        Some("LOTTERY_DISABLED") => tr("宝箱活动未开启", "The chest event is off").into(),
        Some("LOTTERY_NOT_ACTIVE") => {
            tr("不在活动时间内", "The chest event is not running right now").into()
        }
        Some("LOTTERY_NO_CHESTS") | Some("LOTTERY_NO_DRAWS") => {
            tr("没有可开启的宝箱", "You have no chests to open").into()
        }
        Some("LOTTERY_BUY_DISABLED") => {
            tr("现在不能购买宝箱", "Chests cannot be bought right now").into()
        }
        Some("LOTTERY_BUY_LIMIT") => tr(
            "已达到今日购买上限",
            "You have reached today's purchase limit",
        )
        .into(),
        Some("LOTTERY_INSUFFICIENT_BALANCE") => {
            tr("余额不足，无法购买", "Not enough balance to buy").into()
        }
        Some("LOTTERY_BUY_SOLD_OUT") => match env
            .message
            .chars()
            .filter(char::is_ascii_digit)
            .collect::<String>()
        {
            n if n.is_empty() || n == "0" => {
                tr("今日宝箱已售罄", "Chests are sold out for today").into()
            }
            n => tr_fmt!("今日仅剩 {n} 个可购买", "Only {n} left to buy today"),
        },
        Some("LOTTERY_CHEST_FULL") => tr(
            "宝箱已满，先开启一些再购买",
            "Your chests are full. Open some before buying more.",
        )
        .into(),
        Some("LOTTERY_INVALID_COUNT") => {
            tr("宝箱数量不正确", "That number of chests is not allowed").into()
        }
        Some("TRANSFER_INVALID_AMOUNT") => tr(
            "转账金额至少 $10，最多两位小数",
            "Transfer at least $10, with at most two decimals",
        )
        .into(),
        Some("TRANSFER_PASSWORD_REQUIRED") => tr("请输入登录密码", "Enter your password").into(),
        Some("TRANSFER_PASSWORD_INCORRECT") => {
            tr("登录密码不正确", "That password is not correct").into()
        }
        Some("TRANSFER_RECIPIENT_REQUIRED") => tr(
            "请输入收款人的邮箱或用户名",
            "Enter the recipient's email or username",
        )
        .into(),
        Some("TRANSFER_RECIPIENT_NOT_FOUND") => {
            tr("没有找到这个用户", "No account matches that").into()
        }
        Some("TRANSFER_RECIPIENT_AMBIGUOUS") => tr(
            "有多个用户使用这个用户名，请改用邮箱",
            "Several accounts use that username. Use their email instead.",
        )
        .into(),
        Some("TRANSFER_RECIPIENT_UNAVAILABLE") => {
            tr("收款账号已停用", "That account is disabled").into()
        }
        Some("TRANSFER_SELF") => tr("不能转给自己", "You cannot transfer to yourself").into(),
        Some("TRANSFER_INSUFFICIENT_BALANCE") => tr("余额不足", "Not enough balance").into(),
        Some("INVITE_NOT_ALLOWED") => tr(
            "你的账号还不能生成邀请链接",
            "Your account cannot create invite links yet",
        )
        .into(),
        Some("INVITE_LIMIT") => tr(
            "可用的邀请链接已达上限，先撤回或等它过期",
            "You have reached the limit of open invite links. Revoke one or wait for it to expire.",
        )
        .into(),
        Some("INVITE_NOT_FOUND") => tr(
            "邀请链接不存在或已失效",
            "That invite link no longer exists",
        )
        .into(),
        Some("RATE_LIMITED") => tr(
            "操作太频繁，请稍后再试",
            "Too many attempts. Try again later.",
        )
        .into(),
        _ => env.message.clone(),
    }
}

#[derive(Deserialize)]
#[serde(from = "WireEnvelope")]
struct Envelope {
    code: i64,
    reason: Option<String>,
    message: String,
    data: Option<Value>,
}

// Relay handlers send a numeric code and a reason. Middleware (including
// TOTP step-up) sends the reason directly in the string code field.
#[derive(Deserialize)]
struct WireEnvelope {
    #[serde(default)]
    code: Option<Value>,
    reason: Option<String>,
    #[serde(default)]
    message: String,
    data: Option<Value>,
}

impl From<WireEnvelope> for Envelope {
    fn from(wire: WireEnvelope) -> Self {
        let mut reason = wire.reason.filter(|s| !s.is_empty());
        let code = match wire.code {
            None => 0,
            Some(Value::String(s)) => {
                reason.get_or_insert(s);
                -1
            }
            Some(n) => n.as_i64().unwrap_or(-1),
        };
        Self {
            code,
            reason,
            message: wire.message,
            data: wire.data,
        }
    }
}

struct ClientState {
    http: reqwest::Client,
    no_redirect_http: reqwest::Client,
    snapshot: crate::proxy::ProxySnapshot,
    checked_at: Instant,
    generation: u64,
}

pub struct Client {
    state: std::sync::RwLock<ClientState>,
    pub network: crate::station::NetworkConfig,
    origin: String,
    admin_config: AdminConfig,
    user_agent: String,
    snapshot_provider: Arc<dyn Fn() -> crate::proxy::ProxySnapshot + Send + Sync>,
}

/// HTTP verbs the admin pages use.
#[derive(Debug, Clone, Copy)]
pub enum Method {
    Get,
    Post,
    Put,
}

impl Client {
    #[cfg(test)]
    pub fn new(origin: &str, admin_origin: &str, device_id: &str) -> Result<Self> {
        Self::with_admin(origin, AdminConfig::from_origin(admin_origin), device_id)
    }

    #[cfg(test)]
    pub fn with_admin(origin: &str, admin_config: AdminConfig, device_id: &str) -> Result<Self> {
        Self::configured(origin, admin_config, device_id, Default::default())
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub fn with_snapshot_provider(
        mut self,
        provider: impl Fn() -> crate::proxy::ProxySnapshot + Send + Sync + 'static,
    ) -> Self {
        let provider: Arc<dyn Fn() -> crate::proxy::ProxySnapshot + Send + Sync> =
            Arc::new(provider);
        let snapshot = provider();
        let generation = self
            .state
            .read()
            .expect("client state lock")
            .generation
            .wrapping_add(1);
        let (http, no_redirect_http) =
            Self::build_clients(&self.network, &self.user_agent, &snapshot)
            .expect("test snapshot provider must build valid clients");
        self.snapshot_provider = provider;
        let mut state = self.state.write().expect("client state lock");
        state.http = http;
        state.no_redirect_http = no_redirect_http;
        state.snapshot = snapshot;
        state.checked_at = Instant::now();
        state.generation = generation;
        drop(state);
        self
    }

    pub fn reconfigure(
        &self,
        device: &str,
        network: crate::station::NetworkConfig,
    ) -> Result<Self> {
        Self::configured(&self.origin, self.admin_config.clone(), device, network)
    }

    pub fn configured(
        origin: &str,
        admin_config: AdminConfig,
        device_id: &str,
        network: crate::station::NetworkConfig,
    ) -> Result<Self> {
        let ua = user_agent(device_id);
        let snapshot = crate::proxy::current();
        let (http, no_redirect_http) = Self::build_clients(&network, &ua, &snapshot)?;
        Ok(Self {
            state: std::sync::RwLock::new(ClientState {
                http,
                no_redirect_http,
                snapshot: snapshot.clone(),
                checked_at: Instant::now(),
                generation: 0,
            }),
            network,
            origin: origin.trim_end_matches('/').to_string(),
            admin_config: admin_config.normalized(),
            user_agent: ua,
            snapshot_provider: Arc::new(crate::proxy::current),
        })
    }

    fn build_clients(
        network: &crate::station::NetworkConfig,
        ua: &str,
        snapshot: &crate::proxy::ProxySnapshot,
    ) -> Result<(reqwest::Client, reqwest::Client)> {
        let http = network
            .builder_with_snapshot(snapshot)?
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt
                    .previous()
                    .first()
                    .is_some_and(|first| first.origin() == attempt.url().origin())
                {
                    reqwest::redirect::Policy::default().redirect(attempt)
                } else {
                    attempt.error("Cross-station redirect refused")
                }
            }))
            .user_agent(ua.to_owned())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(Error::from_reqwest)?;
        let no_redirect_http = network
            .builder_with_snapshot(snapshot)?
            .user_agent(ua.to_owned())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(Error::from_reqwest)?;
        Ok((http, no_redirect_http))
    }

    fn refresh_proxy(&self, force: bool) -> Result<u64> {
        if self.network.mode != crate::station::NetworkMode::System {
            return Ok(self.state.read().expect("client state lock").generation);
        }
        let (baseline_generation, baseline_snapshot, checked_at) = {
            let state = self.state.read().expect("client state lock");
            (state.generation, state.snapshot.clone(), state.checked_at)
        };
        let now = Instant::now();
        if !force && now.duration_since(checked_at) < Duration::from_secs(1) {
            return Ok(baseline_generation);
        }
        let snapshot = (self.snapshot_provider)();
        if snapshot == baseline_snapshot {
            let mut state = self.state.write().expect("client state lock");
            if state.generation == baseline_generation {
                state.checked_at = now;
            }
            return Ok(state.generation);
        }
        let generation = baseline_generation.wrapping_add(1);
        let (http, no_redirect_http) =
            Self::build_clients(&self.network, &self.user_agent, &snapshot)?;
        let mut state = self.state.write().expect("client state lock");
        if state.generation == baseline_generation && state.snapshot != snapshot {
            state.http = http;
            state.no_redirect_http = no_redirect_http;
            state.snapshot = snapshot;
            state.checked_at = now;
            state.generation = generation;
        }
        Ok(state.generation)
    }

    pub fn http(&self) -> reqwest::Client {
        let _ = self.refresh_proxy(false);
        self.state.read().expect("client state lock").http.clone()
    }
    pub fn no_redirect_http(&self) -> reqwest::Client {
        let _ = self.refresh_proxy(false);
        self.state
            .read()
            .expect("client state lock")
            .no_redirect_http
            .clone()
    }

    async fn send_request(
        &self,
        req: reqwest::RequestBuilder,
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        self.send_request_with(req, false).await
    }

    pub(crate) async fn send_no_redirect_request(
        &self,
        req: reqwest::RequestBuilder,
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        self.send_request_with(req, true).await
    }

    async fn send_request_with(
        &self,
        builder: reqwest::RequestBuilder,
        no_redirect: bool,
    ) -> std::result::Result<reqwest::Response, reqwest::Error> {
        let retry_builder = builder.try_clone();
        let request = builder.build()?;
        let (client, sent_generation) = {
            let state = self.state.read().expect("client state lock");
            (
                if no_redirect {
                    state.no_redirect_http.clone()
                } else {
                    state.http.clone()
                },
                state.generation,
            )
        };
        match client.execute(request).await {
            Err(error)
                if self.network.mode == crate::station::NetworkMode::System
                    && error.is_connect() =>
            {
                let refreshed_generation = self.refresh_proxy(true).unwrap_or(sent_generation);
                if refreshed_generation != sent_generation {
                    if let Some(builder) = retry_builder {
                        let retry = builder.build()?;
                        let client = {
                            let state = self.state.read().expect("client state lock");
                            if no_redirect {
                                state.no_redirect_http.clone()
                            } else {
                                state.http.clone()
                            }
                        };
                        return client.execute(retry).await;
                    }
                }
                Err(error)
            }
            result => result,
        }
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// The User-Agent every request carries; the relay ties the session to
    /// the device ID in it, so a WebSocket handshake must send it too.
    #[allow(dead_code)]
    pub fn user_agent(&self) -> &str {
        &self.user_agent
    }

    /// Sends an authenticated request. Any 401 (expired, revoked, missing
    /// token) means the access token is no longer good.
    async fn send<T: DeserializeOwned>(&self, req: reqwest::RequestBuilder) -> Result<T> {
        self.send_authenticated(req, false).await
    }

    async fn send_no_redirect<T: DeserializeOwned>(
        &self,
        req: reqwest::RequestBuilder,
    ) -> Result<T> {
        self.send_authenticated_with(req, false, true).await
    }

    async fn send_authenticated<T: DeserializeOwned>(
        &self,
        req: reqwest::RequestBuilder,
        agent_tokens_collection: bool,
    ) -> Result<T> {
        self.send_authenticated_with(req, agent_tokens_collection, false)
            .await
    }

    async fn send_authenticated_with<T: DeserializeOwned>(
        &self,
        req: reqwest::RequestBuilder,
        agent_tokens_collection: bool,
        no_redirect: bool,
    ) -> Result<T> {
        let response = if no_redirect {
            self.send_no_redirect_request(req).await
        } else {
            self.send_request(req).await
        }
        .map_err(Error::from_reqwest)?;
        match Self::read_response(response, agent_tokens_collection).await {
            Err(Unauth401(_)) => Err(Error::Unauthorized),
            Err(Other(e)) => Err(e),
            Ok(v) => Ok(v),
        }
    }

    /// Sends a login-type request, where a 401 carries a message for the user
    /// (wrong password, bad 2FA code) rather than meaning "session expired".
    async fn send_public<T: DeserializeOwned>(&self, req: reqwest::RequestBuilder) -> Result<T> {
        let response = self.send_request(req).await.map_err(Error::from_reqwest)?;
        Self::read_public_response(response).await
    }

    async fn read_public_response<T: DeserializeOwned>(response: reqwest::Response) -> Result<T> {
        match Self::read_response(response, false).await {
            Err(Unauth401(env)) => {
                let message = env
                    .as_ref()
                    .map(friendly)
                    .filter(|message| !message.is_empty());
                Err(Error::Api(
                    message.unwrap_or_else(|| bad_credentials().into()),
                ))
            }
            Err(Other(e)) => Err(e),
            Ok(v) => Ok(v),
        }
    }

    async fn read_response<T: DeserializeOwned>(
        resp: reqwest::Response,
        agent_tokens_collection: bool,
    ) -> std::result::Result<T, RawErr> {
        let status = resp.status();
        if agent_tokens_collection && matches!(status.as_u16(), 404 | 405 | 501) {
            return Err(Other(Error::AgentTokensUnsupported));
        }
        if status.is_redirection() {
            return Err(Other(Error::Api(
                tr(
                    "管理端接入鉴权未通过，请检查本机管理端访问凭据",
                    "Admin access gate rejected this request; check local access credentials",
                )
                .into(),
            )));
        }
        let banned = resp
            .headers()
            .get("x-security-guard")
            .is_some_and(|v| v == "ip_banned");
        let body = resp.text().await.map_err(|e| {
            Other(Self::relay_unavailable(status).unwrap_or_else(|| Error::from_reqwest(e)))
        })?;
        Self::decode_response(status, banned, &body)
    }

    fn relay_unavailable(status: reqwest::StatusCode) -> Option<Error> {
        (status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT)
            .then(|| Error::RelayUnavailable(status.as_u16()))
    }

    fn decode_response<T: DeserializeOwned>(
        status: reqwest::StatusCode,
        banned: bool,
        body: &str,
    ) -> std::result::Result<T, RawErr> {
        let parsed = serde_json::from_str::<Envelope>(body);
        if status == reqwest::StatusCode::FORBIDDEN && (banned || body.contains("ip_banned")) {
            return Err(Other(Error::Api(
                tr("当前 IP 已被封禁", "Access from this IP is banned.").into(),
            )));
        }
        if let Some(error) = parsed
            .as_ref()
            .ok()
            .and_then(|env| env.reason.as_deref())
            .and_then(Error::coded)
        {
            return Err(Other(error));
        }
        if let Some(error) = Self::relay_unavailable(status) {
            return Err(Other(error));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(Unauth401(parsed.ok()));
        }
        let env = parsed.map_err(|_| {
            if status == reqwest::StatusCode::FORBIDDEN
                && serde_json::from_str::<Value>(body).is_err()
            {
                return Other(Error::coded("IP_BLOCKED").unwrap());
            }
            Other(Error::Api(tr_fmt!(
                "中转站返回了无法识别的响应（HTTP {status}）",
                "The relay sent a response we could not read (HTTP {status})"
            )))
        })?;
        if env.code != 0 {
            let message = friendly(&env);
            return Err(Other(Error::Api(if message.is_empty() {
                format!("HTTP {status}")
            } else {
                message
            })));
        }
        if !status.is_success() {
            return Err(Other(Error::Api(format!("HTTP {status}"))));
        }
        serde_json::from_value(env.data.unwrap_or(Value::Null)).map_err(|e| {
            Other(Error::Api(tr_fmt!(
                "响应格式不符：{e}",
                "Unexpected response format: {e}"
            )))
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.origin, path)
    }

    fn admin_url(&self, path: &str) -> String {
        format!("{}/api/v1/admin{}", self.admin_config.origin, path)
    }

    /// An admin API call on the local-configured ops origin with the same
    /// bearer token, device-bound User-Agent, and optional Cloudflare Access
    /// service-token headers. `path` is relative to `/api/v1/admin`.
    /// Writes carry an `Idempotency-Key`, which some admin routes require.
    pub async fn admin(
        &self,
        access: &str,
        method: Method,
        path: &str,
        query: &[(String, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        if self.admin_config.origin.is_empty() {
            return Err(Error::Api(
                tr(
                    "管理端尚未配置：请在本机凭据目录写入 admin 配置后重试",
                    "Admin surface is not configured on this machine; add local admin settings first",
                )
                .into(),
            ));
        }
        let cf_headers = match (
            self.admin_config.cf_access_client_id.as_deref(),
            self.admin_config.cf_access_client_secret.as_deref(),
        ) {
            (Some(id), Some(secret)) => Some((id, secret)),
            (None, None) => None,
            _ => {
                return Err(Error::Api(
                    tr(
                        "管理端访问凭据不完整：需要同时配置 Client ID 和 Client Secret",
                        "Incomplete admin access credentials: both client ID and client secret are required",
                    )
                    .into(),
                ));
            }
        };
        let url = self.admin_url(path);
        let req = match method {
            Method::Get => self.no_redirect_http().get(url),
            Method::Post => self.no_redirect_http().post(url),
            Method::Put => self.no_redirect_http().put(url),
        };
        let mut req = req.query(query).bearer_auth(access);
        if let Some((id, secret)) = cf_headers {
            req = req
                .header("CF-Access-Client-Id", id)
                .header("CF-Access-Client-Secret", secret);
        }
        if !matches!(method, Method::Get) {
            req = req.header("Idempotency-Key", uuid::Uuid::new_v4().to_string());
        }
        if let Some(b) = body {
            req = req.json(b);
        }
        self.send_no_redirect(req).await
    }

    /// The lucky draw as this account sees it today.
    pub async fn lottery(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/lottery"))
                .bearer_auth(access),
        )
        .await
    }

    /// Opens up to `count` chests (1..10), today's low-spend ones first; the relay picks the prizes.
    pub async fn lottery_open(&self, access: &str, count: u32) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/lottery/open"))
                .bearer_auth(access)
                .json(&json!({ "count": count })),
        )
        .await
    }

    /// Buys chests with balance.
    pub async fn lottery_buy(&self, access: &str, count: u32) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/lottery/buy"))
                .bearer_auth(access)
                .json(&json!({ "count": count })),
        )
        .await
    }

    pub async fn redeem(&self, access: &str, code: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/redeem"))
                .bearer_auth(access)
                .json(&json!({ "code": code })),
        )
        .await
    }

    /// Paged: `{ items, total, page, page_size }`.
    pub async fn redeem_history(&self, access: &str, page: u32, page_size: u32) -> Result<Value> {
        let q = [
            ("page", page.max(1)),
            ("page_size", page_size.clamp(1, 100)),
        ];
        self.send(
            self.http()
                .get(self.url("/api/v1/redeem/history"))
                .query(&q)
                .bearer_auth(access),
        )
        .await
    }

    /// Time-limited token packs, newest first: `[{ group_name, tokens_total, tokens_used, expires_at, status }]`.
    pub async fn token_packs(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/redeem/token-packs"))
                .bearer_auth(access),
        )
        .await
    }

    /// Moves balance to another account found by email or username; the password confirms it.
    pub async fn transfer(
        &self,
        access: &str,
        recipient: &str,
        amount: f64,
        password: &str,
    ) -> Result<Value> {
        let body = json!({ "recipient": recipient, "amount": amount, "password": password });
        self.send(
            self.http()
                .post(self.url("/api/v1/transfer"))
                .bearer_auth(access)
                .json(&body),
        )
        .await
    }

    /// `{ allowed, limit, open, ttl_days, items }`; `allowed` is false unless the admin turned invites on.
    pub async fn invites(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/invites"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn invite_create(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/invites"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn invite_revoke(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .delete(self.url(&format!("/api/v1/invites/{id}")))
                .bearer_auth(access),
        )
        .await
    }

    /// Announcements this account can see now, unread first: `[{ id, title, content, notify_mode, read_at, created_at }]`.
    pub async fn announcements(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/announcements"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn announcement_read(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/announcements/{id}/read")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn public_settings(&self) -> Result<PublicSettings> {
        self.send_public(self.http().get(self.url("/api/v1/settings/public")))
            .await
    }

    pub async fn desktop_exchange(
        &self,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
    ) -> Result<(User, Tokens)> {
        let req = self
            .no_redirect_http()
            .post(self.url("/api/v1/auth/desktop/exchange"))
            .json(&json!({
                "code": code,
                "code_verifier": code_verifier,
                "redirect_uri": redirect_uri,
            }));
        let response = self
            .send_no_redirect_request(req)
            .await
            .map_err(Error::from_reqwest)?;
        if response.status().is_redirection() {
            return Err(Error::Api(
                tr(
                "中转站返回异常重定向，已中止登录",
                "The relay returned an unexpected redirect; sign-in was aborted",
                )
                .into(),
            ));
        }
        Self::login_details(Self::read_public_response(response).await?)
    }

    pub async fn login(
        &self,
        email: &str,
        password: &str,
    ) -> Result<(LoginOutcome, Option<Tokens>)> {
        let v: Value = self
            .send_public(
                self.http()
                    .post(self.url("/api/v1/auth/login"))
                    .json(&json!({
                "email": email,
                "password": password,
                    })),
            )
            .await?;
        Self::finish_login(v)
    }

    pub async fn login_2fa(
        &self,
        temp_token: &str,
        code: &str,
    ) -> Result<(LoginOutcome, Option<Tokens>)> {
        let v: Value = self
            .send_public(
                self.http()
                    .post(self.url("/api/v1/auth/login/2fa"))
                    .json(&json!({
                "temp_token": temp_token,
                "totp_code": code,
                    })),
            )
            .await?;
        Self::finish_login(v)
    }

    fn finish_login(v: Value) -> Result<(LoginOutcome, Option<Tokens>)> {
        if v.get("requires_2fa").and_then(Value::as_bool) == Some(true) {
            let temp_token = v["temp_token"].as_str().unwrap_or_default().to_string();
            let email_masked = v["user_email_masked"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            return Ok((
                LoginOutcome::TwoFactor {
                    temp_token,
                    email_masked,
                },
                None,
            ));
        }
        let (user, tokens) = Self::login_details(v)?;
        Ok((LoginOutcome::Done { user }, Some(tokens)))
    }

    fn login_details(v: Value) -> Result<(User, Tokens)> {
        let tokens: Tokens = serde_json::from_value(v.clone()).map_err(|e| {
            Error::Api(tr_fmt!(
                "登录响应缺少令牌：{e}",
                "The sign-in response had no token: {e}"
            ))
        })?;
        let user: User = serde_json::from_value(v["user"].clone()).map_err(|e| {
            Error::Api(tr_fmt!(
                "登录响应缺少用户信息：{e}",
                "The sign-in response had no user: {e}"
            ))
        })?;
        Ok((user, tokens))
    }

    pub async fn refresh(&self, refresh_token: &str) -> Result<Tokens> {
        self.send(
            self.http()
                .post(self.url("/api/v1/auth/refresh"))
                .json(&json!({ "refresh_token": refresh_token })),
        )
        .await
    }

    pub async fn logout(&self, refresh_token: Option<&str>) {
        let body = json!({ "refresh_token": refresh_token.unwrap_or_default() });
        let _ = self
            .send_request(
                self.http()
                    .post(self.url("/api/v1/auth/logout"))
                    .json(&body),
            )
            .await;
    }

    pub async fn profile(&self, access: &str) -> Result<User> {
        self.send(
            self.http()
                .get(self.url("/api/v1/user/profile"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn desktop_gateway_token(&self, access: &str) -> Result<DesktopGatewayToken> {
        let response = self
            .send_no_redirect_request(
                self.no_redirect_http()
                    .post(self.url("/api/v1/desktop/gateway-token"))
                    .bearer_auth(access),
            )
            .await
            .map_err(Error::from_reqwest)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(Error::Api(tr(
                "当前中转站不支持 Desktop Direct Gateway Token，请升级 Relay 后重试",
                "This relay does not support Desktop Direct Gateway Tokens. Upgrade Relay and try again.",
            ).into()));
        }
        match Self::read_response(response, false).await {
            Err(Unauth401(_)) => Err(Error::Unauthorized),
            Err(Other(e)) => Err(e),
            Ok(token) => Ok(token),
        }
    }

    pub async fn groups(&self, access: &str) -> Result<Vec<Group>> {
        self.send(
            self.http()
                .get(self.url("/api/v1/groups/available"))
                .bearer_auth(access),
        )
        .await
    }

    /// The account's own multipliers by group id, where an admin set one.
    pub async fn group_rates(&self, access: &str) -> Result<std::collections::HashMap<i64, f64>> {
        let m: Option<std::collections::HashMap<String, f64>> = self
            .send(
                self.http()
                    .get(self.url("/api/v1/groups/rates"))
                    .bearer_auth(access),
            )
            .await?;
        Ok(m.unwrap_or_default()
            .into_iter()
            .filter_map(|(k, v)| Some((k.parse().ok()?, v)))
            .collect())
    }

    /// Yuan per US dollar as set in the relay admin (the subscription
    /// exchange rate); 0 when unset.
    pub async fn cny_per_usd(&self, access: &str) -> Result<f64> {
        let v: Value = self
            .send(
                self.http()
                    .get(self.url("/api/v1/payment/config"))
                    .bearer_auth(access),
            )
            .await?;
        Ok(v.get("subscription_usd_to_cny_rate")
            .and_then(Value::as_f64)
            .unwrap_or(0.0))
    }

    pub async fn keys(&self, access: &str) -> Result<Vec<ApiKey>> {
        self.key_page(access).await
    }

    pub async fn agent_tokens_list(&self, access: &str) -> Result<Vec<AgentToken>> {
        let req = self
            .http()
            .get(self.url(AGENT_TOKENS_PATH))
            .query(&[("include_revoked", false)])
            .bearer_auth(access);
        self.send_authenticated(req, true).await
    }

    pub async fn agent_token_create(
        &self,
        access: &str,
        req: &CreateAgentTokenRequest,
    ) -> Result<CreatedAgentToken> {
        let req = self
            .http()
            .post(self.url(AGENT_TOKENS_PATH))
            .bearer_auth(access)
            .json(req);
        self.send_authenticated(req, true).await
    }

    pub async fn agent_token_update(
        &self,
        access: &str,
        id: i64,
        req: &UpdateAgentTokenRequest,
    ) -> Result<AgentToken> {
        self.send(
            self.http()
                .patch(self.url(&format!("{AGENT_TOKENS_PATH}/{id}")))
                .bearer_auth(access)
                .json(req),
        )
        .await
    }

    pub async fn agent_token_revoke(&self, access: &str, id: i64) -> Result<()> {
        #[derive(Deserialize)]
        struct Revoked {
            id: i64,
            revoked: bool,
        }
        let result: Revoked = self
            .send(
                self.http()
                    .delete(self.url(&format!("{AGENT_TOKENS_PATH}/{id}")))
                    .bearer_auth(access),
            )
            .await?;
        if result.id != id || !result.revoked {
            return Err(Error::Api(
                tr(
                    "中转站未确认令牌已撤销",
                    "The relay did not confirm token revocation",
                )
                .into(),
            ));
        }
        Ok(())
    }

    pub async fn agent_token_audit_logs(
        &self,
        access: &str,
        id: i64,
        page: i64,
        page_size: i64,
    ) -> Result<AgentTokenAuditLogPage> {
        let req = self
            .http()
            .get(self.url(&format!("{AGENT_TOKENS_PATH}/{id}/audit-logs")))
            .query(&[("page", page), ("page_size", page_size)])
            .bearer_auth(access);
        self.send(req).await
    }

    /// Every key with all the fields the relay sends, for the keys page.
    pub async fn keys_full(&self, access: &str) -> Result<Vec<serde_json::Map<String, Value>>> {
        self.key_page(access).await
    }

    async fn key_page<T: DeserializeOwned>(&self, access: &str) -> Result<Vec<T>> {
        const SIZE: usize = 200;
        const MAX_PAGES: usize = 1000;
        #[derive(Deserialize)]
        struct Page {
            items: Vec<Value>,
            total: Option<usize>,
        }
        let mut all = Vec::new();
        let mut ids = std::collections::HashSet::new();
        let incomplete = || {
            Error::Api(
                tr(
                    "密钥分页数据不完整，请重试",
                    "Incomplete key list. Please retry.",
                )
                .into(),
            )
        };
        for page in 1..=MAX_PAGES {
            let p: Page = self
                .send(
                    self.http()
                        .get(self.url("/api/v1/keys"))
                .query(&[("page", page), ("page_size", SIZE)])
                        .bearer_auth(access),
                )
                .await?;
            let count = p.items.len();
            let before = all.len();
            for item in p.items {
                let id = item["id"].as_i64().ok_or_else(incomplete)?;
                if ids.insert(id) {
                    all.push(serde_json::from_value(item).map_err(|_| incomplete())?);
                }
            }
            // An older relay may omit total. With a total, even a short
            // page can be intermediate when the server clamps page_size.
            if p.total.map_or(count < SIZE, |total| all.len() >= total) {
                return Ok(all);
            }
            if all.len() == before {
                return Err(incomplete());
            }
        }
        Err(incomplete())
    }

    pub async fn omni_key_create(&self, access: &str, name: Option<&str>) -> Result<Value> {
        let mut body = json!({});
        if let Some(name) = name.map(str::trim).filter(|s| !s.is_empty()) {
            body["name"] = name.into();
        }
        self.send(
            self.http()
                .post(self.url("/api/v1/keys/omni"))
                .bearer_auth(access)
                .json(&body),
        )
        .await
    }

    /// Creates a key from the relay's create body (name, group_id, quota, ...).
    pub async fn create_key_with(&self, access: &str, body: &Value) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/keys"))
                .bearer_auth(access)
                .json(body),
        )
        .await
    }

    /// Changes only the fields present in `body`.
    pub async fn update_key(&self, access: &str, id: i64, body: &Value) -> Result<Value> {
        self.send(
            self.http()
                .put(self.url(&format!("/api/v1/keys/{id}")))
                .bearer_auth(access)
                .json(body),
        )
        .await
    }

    /// Today's and the last 7 days' spend per key id. The relay takes at most
    /// 100 ids per call; relays before `.66` ignore `days` and send 30 days.
    pub async fn key_costs(
        &self,
        access: &str,
        ids: &[i64],
    ) -> Result<std::collections::HashMap<i64, KeyCost>> {
        #[derive(Deserialize)]
        struct Out {
            #[serde(default)]
            stats: std::collections::HashMap<String, KeyCost>,
        }
        let mut all = std::collections::HashMap::new();
        for chunk in ids.chunks(100) {
            let o: Out = self
                .send(
                    self.http()
                        .post(self.url("/api/v1/usage/dashboard/api-keys-usage"))
                        .bearer_auth(access)
                        .json(&key_costs_body(chunk)),
                )
                .await?;
            all.extend(
                o.stats
                    .into_iter()
                    .filter_map(|(k, v)| Some((k.parse().ok()?, v))),
            );
        }
        Ok(all)
    }

    /// The service status probes, one per monitored provider route.
    pub async fn monitors(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/channel-monitors"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn create_key(&self, access: &str, name: &str, group_id: i64) -> Result<ApiKey> {
        self.send(
            self.http()
                .post(self.url("/api/v1/keys"))
                .bearer_auth(access)
                .json(&json!({ "name": name, "group_id": group_id })),
        )
        .await
    }

    pub async fn delete_key(&self, access: &str, id: i64) -> Result<()> {
        let _: Value = self
            .send(
                self.http()
                    .delete(self.url(&format!("/api/v1/keys/{id}")))
                    .bearer_auth(access),
            )
            .await?;
        Ok(())
    }

    /// Usage dashboard data passed through as the relay returns it: `stats`
    /// for the totals, `snapshot` for the trend and per-model breakdown.
    /// `query` holds `start_date`, `end_date`, `timezone` and, optionally,
    /// `api_key_id` and `granularity`.
    pub async fn usage(
        &self,
        access: &str,
        kind: UsageKind,
        query: &[(String, String)],
    ) -> Result<Value> {
        let path = match kind {
            UsageKind::Stats => "/api/v1/usage/stats",
            UsageKind::Snapshot => "/api/v1/usage/dashboard/snapshot-v2",
            UsageKind::Records => "/api/v1/usage",
        };
        self.send(
            self.http()
                .get(self.url(path))
                .query(query)
                .bearer_auth(access),
        )
        .await
    }

    /// Model ids the key's group serves. All relay platforms answer with a
    /// `data: [{ id }]` list, whatever else they include.
    pub async fn models(&self, api_key: &str) -> Result<Vec<String>> {
        self.probe_models(api_key, false).await
    }

    pub async fn probe_models(&self, api_key: &str, gemini: bool) -> Result<Vec<String>> {
        let req = if gemini {
            self.no_redirect_http()
                .get(self.url("/v1beta/models"))
                .header("x-goog-api-key", api_key)
        } else {
            self.no_redirect_http()
                .get(self.url("/v1/models"))
                .bearer_auth(api_key)
                .header("x-api-key", api_key)
        };
        let resp = self
            .send_no_redirect_request(req)
            .await
            .map_err(Error::from_reqwest)?;
        if matches!(resp.status().as_u16(), 401 | 403) {
            let status = resp.status().as_u16();
            if status == 403 {
                if let Err(Other(error @ Error::Coded { .. })) =
                    Self::read_response::<Value>(resp, false).await
                {
                    return Err(error);
                }
            }
            return Err(Error::Api(tr_fmt!(
                "中转站拒绝了密钥（HTTP {status}），请检查密钥和分组权限",
                "Relay authentication failed (HTTP {status}). Check the key and group permissions."
            )));
        }
        if !resp.status().is_success() {
            return Err(Error::Api(tr_fmt!(
                "获取模型列表失败（HTTP {}）",
                "Could not load the model list (HTTP {})",
                resp.status()
            )));
        }
        let v: Value = resp.json().await.map_err(|e| Error::Api(e.to_string()))?;
        Ok(parse_model_ids(&v))
    }
}

pub fn parse_model_ids(v: &Value) -> Vec<String> {
    let mut ids: Vec<String> = v
        .get("data")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| m.get("id")?.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if let Some(models) = v.get("models").and_then(Value::as_array) {
        ids.extend(
            models
                .iter()
                .filter_map(|m| m.get("name")?.as_str())
                .map(|m| m.trim_start_matches("models/").to_owned()),
        );
    }
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| !id.trim().is_empty() && seen.insert(id.clone()));
    ids
}

#[cfg(test)]
pub(crate) mod test_relay {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    use super::*;

    pub async fn serve(
        responses: Vec<(&'static str, String)>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        serve_with(responses, |_| {}).await
    }

    pub async fn serve_with(
        responses: Vec<(&'static str, String)>,
        mut before_response: impl FnMut(&str) + Send + 'static,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut seen = vec![];
            for (status, body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_request(&mut socket).await;
                before_response(&request);
                seen.push(request);
                let response = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            seen
        });
        (origin, task)
    }

    pub async fn read_request(socket: &mut TcpStream) -> String {
        let mut bytes = vec![];
        loop {
            assert_ne!(socket.read_buf(&mut bytes).await.unwrap(), 0);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = std::str::from_utf8(&bytes[..end]).unwrap();
                let content_length = headers
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .map_or(0, |(_, size)| size.trim().parse::<usize>().unwrap());
                if bytes.len() >= end + 4 + content_length {
                    return String::from_utf8(bytes).unwrap();
                }
            }
        }
    }

    pub fn ok(data: Value) -> (&'static str, String) {
        (
            "200 OK",
            json!({"code": 0, "message": "success", "data": data}).to_string(),
        )
    }

    pub fn token() -> Value {
        json!({
            "id": 7, "name": "Example", "token_prefix": "pat-test", "scopes": ["profile:read"],
            "allowed_ips": [], "source": "desktop_local_mcp", "expires_at": null,
            "last_used_at": null, "last_used_ip": "", "last_used_ua": "", "revoked_at": null,
            "status": "active", "created_at": "2026-11-28T12:00:00Z", "updated_at": "2026-11-28T12:00:00Z"
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    async fn bind_local_listener() -> (TcpListener, u16) {
        let listener = TcpListener::bind(("0.0.0.0", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        (listener, port)
    }

    async fn serve_fixed(
        listener: TcpListener,
        body: String,
        count: usize,
    ) -> tokio::task::JoinHandle<Vec<String>> {
        tokio::spawn(async move {
            let mut requests = Vec::new();
            for _ in 0..count {
                let (mut socket, _) = listener.accept().await.unwrap();
                requests.push(test_relay::read_request(&mut socket).await);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(), body
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        })
    }

    fn proxy_snapshot(proxy: &str) -> crate::proxy::ProxySnapshot {
        crate::proxy::ProxySnapshot {
            http: Some(proxy.to_owned()),
            ..Default::default()
        }
    }

    fn public_settings_body(passkey_enabled: bool) -> String {
        json!({"code":0,"message":"success","data":{"passkey_enabled":passkey_enabled}}).to_string()
    }

    #[tokio::test]
    async fn system_proxy_connect_retry_switches_dead_proxy_and_recovers_concurrently() {
        let dead = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let dead_url = format!("http://{}", dead.local_addr().unwrap());
        drop(dead);
        let (proxy, proxy_port) = bind_local_listener().await;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");
        let proxy_task = serve_fixed(proxy, public_settings_body(true), 2).await;
        let current = Arc::new(std::sync::Mutex::new(proxy_snapshot(&dead_url)));
        let provider = current.clone();
        let client = Client::new("http://example.test", "http://example.test", "test")
            .unwrap()
            .with_snapshot_provider(move || provider.lock().unwrap().clone());
        *current.lock().unwrap() = proxy_snapshot(&proxy_url);
        let (first, second) = tokio::join!(client.public_settings(), client.public_settings());
        assert!(first.unwrap().passkey_enabled);
        assert!(second.unwrap().passkey_enabled);
        let requests = tokio::time::timeout(Duration::from_secs(2), proxy_task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests
            .iter()
            .all(|request| request.starts_with("GET http://example.test/")));
    }

    #[tokio::test]
    async fn system_proxy_connect_retry_switches_proxy_to_direct() {
        let (origin, origin_port) = bind_local_listener().await;
        let origin_url = format!("http://127.0.0.1:{origin_port}");
        let (proxy, proxy_port) = bind_local_listener().await;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");
        let proxy_task = serve_fixed(proxy, public_settings_body(true), 1).await;
        let current = Arc::new(std::sync::Mutex::new(proxy_snapshot(&proxy_url)));
        let provider = current.clone();
        let client = Client::new(&origin_url, &origin_url, "test")
            .unwrap()
            .with_snapshot_provider(move || provider.lock().unwrap().clone());
        assert!(client.public_settings().await.unwrap().passkey_enabled);
        proxy_task.abort();
        *current.lock().unwrap() = crate::proxy::ProxySnapshot::default();
        let direct_task = serve_fixed(origin, public_settings_body(false), 1).await;
        assert!(!client.public_settings().await.unwrap().passkey_enabled);
        let requests = tokio::time::timeout(Duration::from_secs(2), direct_task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn system_proxy_refreshes_direct_to_proxy_after_ttl_and_evicts_pool() {
        let (origin, origin_port) = bind_local_listener().await;
        let origin_url = format!("http://127.0.0.1:{origin_port}");
        let current = Arc::new(std::sync::Mutex::new(crate::proxy::ProxySnapshot::default()));
        let provider = current.clone();
        let client = Client::new(&origin_url, &origin_url, "test")
            .unwrap()
            .with_snapshot_provider(move || provider.lock().unwrap().clone());
        let direct_task = serve_fixed(origin, public_settings_body(false), 1).await;
        assert!(!client.public_settings().await.unwrap().passkey_enabled);
        let (proxy, proxy_port) = bind_local_listener().await;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");
        let proxy_task = serve_fixed(proxy, public_settings_body(true), 1).await;
        *current.lock().unwrap() = proxy_snapshot(&proxy_url);
        tokio::time::sleep(Duration::from_millis(1050)).await;
        assert!(client.public_settings().await.unwrap().passkey_enabled);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), direct_task)
                .await
                .unwrap()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), proxy_task)
                .await
                .unwrap()
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn system_proxy_bypass_routes_direct_and_non_bypassed_through_proxy() {
        let (origin, origin_port) = bind_local_listener().await;
        let direct_url = format!("http://localhost:{origin_port}");
        let proxied_url = format!("http://127.0.0.1:{origin_port}");
        let (proxy, proxy_port) = bind_local_listener().await;
        let proxy_url = format!("http://127.0.0.1:{proxy_port}");
        let proxy_task = serve_fixed(proxy, public_settings_body(true), 1).await;
        let direct_task = serve_fixed(origin, public_settings_body(false), 1).await;
        let snapshot = crate::proxy::ProxySnapshot {
            http: Some(proxy_url.clone()),
            bypass: vec!["localhost".into()],
            ..Default::default()
        };
        let client = Client::new(&direct_url, &direct_url, "test")
            .unwrap()
            .with_snapshot_provider(move || snapshot.clone());
        assert!(!client.public_settings().await.unwrap().passkey_enabled);
        let client = Client::new(&proxied_url, &proxied_url, "test")
            .unwrap()
            .with_snapshot_provider(move || crate::proxy::ProxySnapshot {
                http: Some(proxy_url.clone()),
                bypass: vec!["localhost".into()],
                ..Default::default()
            });
        assert!(client.public_settings().await.unwrap().passkey_enabled);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), direct_task)
                .await
                .unwrap()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), proxy_task)
                .await
                .unwrap()
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn reqwest_network_error_includes_underlying_connection_cause() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let http = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_millis(200))
            .build()
            .unwrap();
        let error = http.get(url).send().await.unwrap_err();
        let message = Error::from_reqwest(error).to_string().to_ascii_lowercase();
        assert!(
            message.contains("connection refused")
                || message.contains("connect error")
                || message.contains("failed to connect"),
            "{message}"
        );
    }

    #[tokio::test]
    async fn payment_resume_surfaces_recognized_relay_errors_including_503_and_408() {
        let cases = [
            ("503 Service Unavailable", 503, "PAYMENT_PROXY_UNAVAILABLE"),
            ("408 Request Timeout", 408, "ORDER_EXPIRED"),
            ("403 Forbidden", 403, "PAYMENT_ACCOUNT_INELIGIBLE"),
            ("403 Forbidden", 403, "PAYMENT_DISABLED"),
            ("403 Forbidden", 403, "BALANCE_PAYMENT_DISABLED"),
            ("400 Bad Request", 400, "ORDER_NOT_PENDING"),
            ("400 Bad Request", 400, "ORDER_EXPIRED"),
            ("400 Bad Request", 400, "ORDER_RESUME_UNAVAILABLE"),
            ("400 Bad Request", 400, "INVALID_ORDER_TYPE"),
        ];
        let replies = cases
            .iter()
            .map(|&(status, code, reason)| {
                (
                    status,
                    json!({"code":code, "reason":reason, "message":"raw"}).to_string(),
                )
            })
            .collect();
        let (origin, seen) = test_relay::serve(replies).await;
        let client = Client::new(&origin, &origin, "d").unwrap();
        for (_, _, reason) in cases {
            let err = client
                .payment_order_resume("mock", 42, None)
                .await
                .unwrap_err();
            assert!(
                matches!(err, Error::Coded { code, message }
                if code == reason && message == Error::coded(reason).unwrap().to_string()),
                "{reason}"
            );
        }
        assert_eq!(seen.await.unwrap().len(), cases.len());
    }

    #[tokio::test]
    async fn relay_unavailable_preserves_status_for_unrecognized_5xx_and_408_bodies() {
        let statuses = [
            ("503 Service Unavailable", 503),
            ("502 Bad Gateway", 502),
            ("408 Request Timeout", 408),
        ];
        let bodies = [
            "",
            "<html>unavailable</html>",
            r#"{"reason":"UNKNOWN","message":"PAYMENT_PROXY_UNAVAILABLE"}"#,
            r#"{"code":0,"data":{}}"#,
        ];
        let replies = statuses
            .iter()
            .flat_map(|&(status, _)| bodies.iter().map(move |body| (status, body.to_string())))
            .collect();
        let (origin, seen) = test_relay::serve(replies).await;
        let client = Client::new(&origin, &origin, "d").unwrap();
        for (_, expected) in statuses {
            for body in bodies {
                let err = client
                    .payment_order_resume("mock", 42, None)
                    .await
                    .unwrap_err();
                assert!(
                    matches!(err, Error::RelayUnavailable(status) if status == expected),
                    "HTTP {expected}, body {body:?}: {err:?}"
                );
            }
        }
        assert_eq!(seen.await.unwrap().len(), statuses.len() * bodies.len());
    }

    #[tokio::test]
    async fn only_recognized_relay_errors_have_a_structured_wire_format() {
        let codes = [
            "IP_BLOCKED",
            "PASSWORD_MANAGED_BY_PRIMARY",
            "BALANCE_MANAGED_BY_PRIMARY",
            "TOO_MANY_PENDING",
            "ALIPAY_MOBILE_NOT_SUPPORTED",
        ];
        let (origin, seen) = test_relay::serve(
            codes
                .iter()
                .map(|reason| {
                    (
                        "400 Bad Request",
                        json!({"code":400, "reason":reason, "message":"raw"}).to_string(),
                    )
                })
                .collect(),
        )
        .await;
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        for code in codes {
            let err = client.public_settings().await.unwrap_err();
            assert_ne!(err.to_string(), "raw");
            assert_eq!(
                serde_json::to_value(&err).unwrap(),
                json!({"code":code, "message":err.to_string()})
            );
        }
        assert_eq!(seen.await.unwrap().len(), codes.len());
        assert_eq!(
            serde_json::to_value(Error::Api("legacy".into())).unwrap(),
            "legacy"
        );
    }

    #[tokio::test]
    async fn public_settings_accepts_only_a_boolean_passkey_flag() {
        let (origin, seen) = test_relay::serve(vec![
            test_relay::ok(json!({"passkey_enabled": true})),
            test_relay::ok(json!({"passkey_enabled": false})),
            test_relay::ok(json!({})),
            test_relay::ok(json!({"passkey_enabled": "true"})),
            test_relay::ok(json!({"passkey_enabled": null})),
            ("404 Not Found", "404 page not found".into()),
        ])
        .await;
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        for expected in [true, false, false, false, false] {
            assert_eq!(
                client.public_settings().await.unwrap().passkey_enabled,
                expected
            );
        }
        assert!(client.public_settings().await.is_err());
        for request in seen.await.unwrap() {
            assert!(request.starts_with("GET /api/v1/settings/public HTTP/1.1\r\n"));
        }
    }

    #[tokio::test]
    async fn desktop_exchange_uses_the_device_user_agent_and_parses_auth_response() {
        let (origin, seen) = test_relay::serve(vec![
            test_relay::ok(json!({
                "user": {"id": 3, "email": "user@example.com"},
                "access_token": "dummy-access", "refresh_token": "dummy-refresh",
            })),
            test_relay::ok(json!({"user": {"id": 3, "email": "user@example.com"}, "access_token": "dummy-access"})),
        ]).await;
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        let redirect_uri = "http://127.0.0.1:12345/callback";
        for refresh in [Some("dummy-refresh"), None] {
            let (user, tokens) = client
                .desktop_exchange("test-code", "test-verifier", redirect_uri)
                .await
                .unwrap();
            assert_eq!(user.id, 3);
            assert_eq!(tokens.access_token, "dummy-access");
            assert_eq!(tokens.refresh_token.as_deref(), refresh);
        }
        for request in seen.await.unwrap() {
            let (headers, body) = request.split_once("\r\n\r\n").unwrap();
            assert!(headers.starts_with("POST /api/v1/auth/desktop/exchange HTTP/1.1\r\n"));
            assert!(headers
                .lines()
                .any(|line| line == format!("user-agent: {}", user_agent("test-device"))));
            assert_eq!(
                serde_json::from_str::<Value>(body).unwrap(),
                json!({
                "code": "test-code", "code_verifier": "test-verifier", "redirect_uri": redirect_uri,
                })
            );
        }
    }

    #[tokio::test]
    async fn station_redirects_cannot_forward_a_refresh_body_to_another_origin() {
        use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};

        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", relay.local_addr().unwrap());
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        let location = format!("http://{}/other", destination.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for target in ["/same-station", &location] {
                let (mut socket, _) = relay.accept().await.unwrap();
                let req = test_relay::read_request(&mut socket).await;
                assert!(req.starts_with("POST "));
                let response = format!(
                    "HTTP/1.1 307 Temporary Redirect\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        tokio::select! {
            result = timeout(Duration::from_secs(5), client.refresh("dummy")) => {
                assert!(matches!(result.unwrap(), Err(Error::Network(_))));
            }
            _ = destination.accept() => panic!("refresh followed a cross-station redirect"),
        }
        timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap();
        let (origin, seen) =
            test_relay::serve(vec![("403 Forbidden", "<html>restricted</html>".into())]).await;
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        assert!(
            matches!(client.models("test").await, Err(Error::Coded { code, .. }) if code == "IP_BLOCKED")
        );
        assert_eq!(seen.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn desktop_exchange_does_not_forward_307_or_308_to_another_origin() {
        use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};

        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("http://{}/forwarded", destination.local_addr().unwrap());
        let redirect_uri = "http://127.0.0.1:12345/callback";
        for status in ["307 Temporary Redirect", "308 Permanent Redirect"] {
            let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", relay.local_addr().unwrap());
            let client = Client::new(&origin, &origin, "test-device").unwrap();
            let response = format!(
                "HTTP/1.1 {status}\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let relay = tokio::spawn(async move {
                let (mut socket, _) = relay.accept().await.unwrap();
                let request = test_relay::read_request(&mut socket).await;
                socket.write_all(response.as_bytes()).await.unwrap();
                request
            });

            let error = tokio::select! {
                result = timeout(Duration::from_secs(5), client.desktop_exchange("test-code", "test-verifier", redirect_uri)) => {
                    result.unwrap().unwrap_err()
                }
                _ = destination.accept() => panic!("desktop exchange followed {status}"),
            };
            assert_eq!(
                error.to_string(),
                tr(
                "中转站返回异常重定向，已中止登录",
                "The relay returned an unexpected redirect; sign-in was aborted",
                )
            );
            let request = relay.await.unwrap();
            assert!(request.starts_with("POST /api/v1/auth/desktop/exchange HTTP/1.1\r\n"));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(body).unwrap(),
                json!({
                "code": "test-code", "code_verifier": "test-verifier", "redirect_uri": redirect_uri,
                })
            );
        }
    }

    #[tokio::test]
    async fn desktop_exchange_localizes_relay_reasons_without_requiring_a_message() {
        let cases = [
            (
                "403 Forbidden",
                "PASSKEY_DISABLED",
                "当前中转站未开启 Passkey 登录",
                "Passkey sign-in is not enabled on this relay",
            ),
            (
                "401 Unauthorized",
                "DESKTOP_AUTH_CODE_INVALID",
                "授权已失效或已过期，请重新使用 Passkey 登录",
                "Authorization expired or invalid. Please sign in with Passkey again.",
            ),
            (
                "400 Bad Request",
                "DESKTOP_AUTH_INVALID_REQUEST",
                "桌面端授权参数无效，请重试",
                "Invalid desktop authorization request. Please try again.",
            ),
            (
                "403 Forbidden",
                "BACKEND_MODE_ADMIN_ONLY",
                "当前站点仅允许管理员登录",
                "Only administrators can sign in right now",
            ),
        ];
        let (origin, seen) = test_relay::serve(
            cases
                .iter()
                .map(|(status, reason, _, _)| {
            (*status, json!({"code": 400, "reason": reason}).to_string())
                })
                .collect(),
        )
        .await;
        let client = Client::new(&origin, &origin, "test-device").unwrap();
        for (_, reason, zh, en) in cases {
            let err = client
                .desktop_exchange("test-code", "test-verifier", "test-uri")
                .await
                .unwrap_err();
            assert_eq!(err.to_string(), tr(zh, en));
            assert_eq!(desktop_auth_error(reason), Some((zh, en)));
        }
        seen.await.unwrap();
    }

    #[tokio::test]
    async fn agent_token_requests_and_responses_match_the_relay_contract() {
        let token = test_relay::token();
        let audit = json!({"items": [{"id": 9, "created_at": "2026-11-28T12:00:00Z", "action": "list",
            "method": "GET", "path": "/api/v1/mcp", "status_code": 200, "latency_ms": 4,
            "client_ip": "127.0.0.1", "user_agent": "test", "extra": {"result": "ok"}}],
            "total": 1, "page": 2, "page_size": 10});
        let created = json!({"token": "dummy-pat", "agent_token": token});
        let (origin, seen) = test_relay::serve(vec![
            test_relay::ok(json!([token])),
            test_relay::ok(created.clone()),
            test_relay::ok(token.clone()),
            test_relay::ok(json!({"id": 7, "revoked": true})),
            test_relay::ok(audit.clone()),
        ])
        .await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let create = json!({"name": "Example", "scopes": ["profile:read"], "expires_in_days": 7,
            "allowed_ips": ["127.0.0.1"], "source": "desktop_local_mcp"});
        let patch = json!({"allowed_ips": [], "scopes": ["keys:read"]});
        let list = c.agent_tokens_list("test-jwt").await.unwrap();
        assert_eq!(serde_json::to_value(list).unwrap(), json!([token]));
        let result = c
            .agent_token_create("test-jwt", &serde_json::from_value(create.clone()).unwrap())
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), created);
        let result = c
            .agent_token_update(
                "test-jwt",
                7,
                &serde_json::from_value(patch.clone()).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), token);
        c.agent_token_revoke("test-jwt", 7).await.unwrap();
        let result = c
            .agent_token_audit_logs("test-jwt", 7, 2, 10)
            .await
            .unwrap();
        assert_eq!(serde_json::to_value(result).unwrap(), audit);

        let seen = seen.await.unwrap();
        for (request, line) in seen.iter().zip([
            "GET /api/v1/user/agent-tokens?include_revoked=false HTTP/1.1",
            "POST /api/v1/user/agent-tokens HTTP/1.1",
            "PATCH /api/v1/user/agent-tokens/7 HTTP/1.1",
            "DELETE /api/v1/user/agent-tokens/7 HTTP/1.1",
            "GET /api/v1/user/agent-tokens/7/audit-logs?page=2&page_size=10 HTTP/1.1",
        ]) {
            assert_eq!(request.lines().next(), Some(line));
            assert!(request
                .lines()
                .any(|l| l.eq_ignore_ascii_case("authorization: Bearer test-jwt")));
        }
        for (index, expected) in [(1, create), (2, patch)] {
            let body = seen[index].split_once("\r\n\r\n").unwrap().1;
            assert_eq!(serde_json::from_str::<Value>(body).unwrap(), expected);
        }
    }

    #[test]
    fn agent_token_create_accepts_null_expiry_and_omitted_options() {
        let req: CreateAgentTokenRequest = serde_json::from_value(json!({
            "name": "Example", "scopes": ["keys:read"], "expires_in_days": null
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(req).unwrap(),
            json!({"name": "Example", "scopes": ["keys:read"]})
        );
    }

    #[tokio::test]
    async fn agent_token_collection_reports_an_unsupported_relay() {
        let (origin, _) =
            test_relay::serve(vec![("404 Not Found", "404 page not found".into())]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        assert!(matches!(
            c.agent_tokens_list("test-jwt").await,
            Err(Error::AgentTokensUnsupported)
        ));
    }

    #[tokio::test]
    async fn desktop_gateway_token_uses_authenticated_endpoint_and_parses_envelope() {
        let (origin, seen) = test_relay::serve(vec![test_relay::ok(json!({
            "token": "cb_dt_test.A-1",
            "expires_at": "2099-01-01T00:00:00Z",
            "expires_in": 7200
        }))])
        .await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let token = c.desktop_gateway_token("access-jwt").await.unwrap();
        assert_eq!(token.token, "cb_dt_test.A-1");
        assert_eq!(token.expires_in, 7200);
        let request = seen.await.unwrap().pop().unwrap();
        assert!(request.starts_with("POST /api/v1/desktop/gateway-token HTTP/1.1"));
        assert!(request
            .lines()
            .any(|line| line.eq_ignore_ascii_case("authorization: Bearer access-jwt")));
    }

    #[tokio::test]
    async fn desktop_gateway_token_reports_upgrade_message_on_404() {
        let (origin, seen) = test_relay::serve(vec![("404 Not Found", "not found".into())]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let error = c
            .desktop_gateway_token("access-jwt")
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("Desktop Direct Gateway Token"));
        assert!(error.contains("升级") || error.contains("Upgrade"));
        assert_eq!(seen.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn desktop_gateway_token_does_not_follow_redirect_to_keys() {
        use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let client = Client::new(&origin, &origin, "d").unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = test_relay::read_request(&mut socket).await;
            socket.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /api/v1/keys\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
            request
        });
        let error = client.desktop_gateway_token("access-jwt").await.unwrap_err();
        assert!(!error.to_string().is_empty());
        let request = timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
        assert!(request.starts_with("POST /api/v1/desktop/gateway-token "));
    }

    // Must match desktopDeviceID in the relay's internal/service/session_binding.go.
    #[test]
    fn user_agent_carries_the_device_id() {
        let ua = user_agent("3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f");
        assert!(ua.starts_with("CloudborneDesktop/"));
        assert!(ua.ends_with("; device=3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f)"));
    }

    #[tokio::test]
    async fn omni_and_both_probe_protocols_reject_auth_failures() {
        let (origin, requests) = test_relay::serve(vec![
            test_relay::ok(json!({"id":12})),
            ("200 OK",json!({"models":[{"name":"models/gemini-pro"}]}).to_string()),
            ("401 Unauthorized","{}".into()),("403 Forbidden","{}".into())
        ]).await;
        let c=Client::new(&origin,&origin,"device").unwrap();
        assert_eq!(c.omni_key_create("test",Some(" Work ")).await.unwrap()["id"],12);
        assert_eq!(c.probe_models("test",true).await.unwrap(),["gemini-pro"]);
        for (gemini, code) in [(false,"401"),(true,"403")] {
            assert!(c.probe_models("test",gemini).await.unwrap_err().to_string().contains(code));
        }
        let seen=requests.await.unwrap();
        assert!(seen[0].starts_with("POST /api/v1/keys/omni ")&&seen[0].contains(r#"{"name":"Work"}"#));
        assert!(seen[1].starts_with("GET /v1beta/models ")&&seen[1].contains("x-goog-api-key: test"));
        assert!(seen[2].starts_with("GET /v1/models ")&&seen[2].contains("Bearer test"));
    }

    #[test]
    fn parses_model_ids_from_any_platform_shape() {
        let anthropic = json!({ "data": [{ "id": "claude-a", "type": "model" }], "has_more": false });
        let openai = json!({ "object": "list", "data": [{ "id": "gpt-x", "object": "model" }, { "id": "gpt-y" }] });
        assert_eq!(parse_model_ids(&anthropic), ["claude-a"]);
        assert_eq!(parse_model_ids(&openai), ["gpt-x", "gpt-y"]);
        assert!(parse_model_ids(&json!({})).is_empty());
    }

    #[test]
    fn envelope_accepts_string_codes() {
        let e: Envelope = serde_json::from_str(r#"{"code":"UNAUTHORIZED","message":"x"}"#).unwrap();
        assert_eq!(e.code, -1);
        let e: Envelope = serde_json::from_str(
            r#"{"code":401,"message":"invalid email or password","reason":"INVALID_CREDENTIALS"}"#,
        )
                .unwrap();
        assert_eq!(friendly(&e), "邮箱或密码不正确");
    }

    #[test]
    fn admin_config_resolves_without_hardcoded_ops_origin() {
        let empty = AdminConfig::resolve(None, None, None, None, None);
        assert_eq!(empty.origin, "");
        assert_eq!(empty.cf_access_client_id, None);
        assert_eq!(empty.cf_access_client_secret, None);

        let fallback =
            AdminConfig::resolve(None, Some("  "), None, None, Some("http://127.0.0.1:8080/"));
        assert_eq!(fallback.origin, "http://127.0.0.1:8080");

        let stored = AdminConfig {
            origin: "https://ops.example/".into(),
            cf_access_client_id: Some("stored-id.access".into()),
            cf_access_client_secret: Some("stored-secret".into()),
        };
        let resolved = AdminConfig::resolve(
            Some(stored),
            Some("https://override.example///"),
            None,
            Some("env-secret"),
            Some("http://127.0.0.1:8080"),
        );
        assert_eq!(resolved.origin, "https://override.example");
        assert_eq!(
            resolved.cf_access_client_id.as_deref(),
            Some("stored-id.access")
        );
        assert_eq!(
            resolved.cf_access_client_secret.as_deref(),
            Some("env-secret")
        );

        let dbg = format!("{resolved:?}");
        assert!(dbg.contains("[redacted]"));
        assert!(!dbg.contains("env-secret"));

        let c = Client::new("https://api.cloudborne.cn", "https://ops.example/", "d").unwrap();
        assert_eq!(
            c.admin_url("/users/3/balance"),
            "https://ops.example/api/v1/admin/users/3/balance"
        );
    }

    #[tokio::test]
    async fn admin_calls_require_config_and_complete_access_headers() {
        let unconfigured =
            Client::with_admin("https://api.cloudborne.cn", AdminConfig::default(), "d").unwrap();
        assert!(matches!(
            unconfigured
                .admin("jwt", Method::Get, "/users", &[], None)
                .await,
            Err(Error::Api(_))
        ));

        let partial = Client::with_admin(
            "https://api.cloudborne.cn",
            AdminConfig {
                origin: "http://127.0.0.1:1".into(),
                cf_access_client_id: Some("id-only.access".into()),
                cf_access_client_secret: None,
            },
            "d",
        )
        .unwrap();
        assert!(matches!(
            partial.admin("jwt", Method::Get, "/users", &[], None).await,
            Err(Error::Api(_))
        ));
    }

    #[tokio::test]
    async fn admin_calls_send_cf_access_headers_and_do_not_follow_redirects() {
        let (origin, seen) = test_relay::serve(vec![
            test_relay::ok(json!({"items": []})),
            ("302 Found", "<html>redirect</html>".into()),
        ])
        .await;
        let c = Client::with_admin(
            &origin,
            AdminConfig {
                origin: origin.clone(),
                cf_access_client_id: Some("client-123.access".into()),
                cf_access_client_secret: Some("secret-xyz".into()),
            },
            "d",
        )
        .unwrap();

        let ok_res = c
            .admin(
                "admin-jwt",
                Method::Post,
                "/users/3/balance",
                &[],
                Some(&json!({"amount": 1})),
            )
            .await
            .unwrap();
        assert_eq!(ok_res, json!({"items": []}));

        let redirect_res = c.admin("admin-jwt", Method::Get, "/users", &[], None).await;
        assert!(matches!(redirect_res, Err(Error::Api(_))));

        let requests = seen.await.unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].starts_with("POST /api/v1/admin/users/3/balance HTTP/1.1"));
        assert!(requests[0]
            .lines()
            .any(|l| l.eq_ignore_ascii_case("authorization: Bearer admin-jwt")));
        assert!(requests[0]
            .lines()
            .any(|l| l.eq_ignore_ascii_case("cf-access-client-id: client-123.access")));
        assert!(requests[0]
            .lines()
            .any(|l| l.eq_ignore_ascii_case("cf-access-client-secret: secret-xyz")));
        assert!(requests[0]
            .lines()
            .any(|l| l.to_ascii_lowercase().starts_with("idempotency-key: ")));
    }

    #[test]
    fn lottery_errors_are_worded() {
        let e: Envelope =
            serde_json::from_str(r#"{"code":409,"message":"x","reason":"LOTTERY_NO_CHESTS"}"#)
                .unwrap();
        assert_eq!(friendly(&e), "没有可开启的宝箱");
        let e: Envelope = serde_json::from_str(
            r#"{"code":409,"message":"x","reason":"LOTTERY_INSUFFICIENT_BALANCE"}"#,
        )
        .unwrap();
        assert_eq!(friendly(&e), "余额不足，无法购买");
        let e: Envelope = serde_json::from_str(
            r#"{"code":409,"message":"今日仅剩 3 个可购买","reason":"LOTTERY_BUY_SOLD_OUT"}"#,
        )
        .unwrap();
        assert_eq!(friendly(&e), "今日仅剩 3 个可购买");
        let e: Envelope = serde_json::from_str(
            r#"{"code":409,"message":"今日宝箱已售罄","reason":"LOTTERY_BUY_SOLD_OUT"}"#,
        )
        .unwrap();
        assert_eq!(friendly(&e), "今日宝箱已售罄");
    }

    #[test]
    fn redeem_errors_are_worded() {
        let e: Envelope = serde_json::from_str(
            r#"{"code":409,"message":"redeem code already used","reason":"REDEEM_CODE_USED"}"#,
        )
        .unwrap();
        assert_eq!(friendly(&e), "这个兑换码已经用过了");
        let e: Envelope = serde_json::from_str(
            r#"{"code":404,"message":"redeem code not found","reason":"REDEEM_CODE_NOT_FOUND"}"#,
        )
        .unwrap();
        assert_eq!(friendly(&e), "兑换码不存在，请检查后重试");
    }

    #[test]
    fn key_costs_ask_for_seven_days() {
        assert_eq!(
            key_costs_body(&[3, 4]),
            json!({ "api_key_ids": [3, 4], "days": 7 })
        );
    }

    /// Answers each connection with `body` and reports the request line and Authorization header.
    async fn mock_relay(
        body: &'static str,
        hits: usize,
    ) -> (String, tokio::task::JoinHandle<Vec<(String, String)>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut seen = vec![];
            for _ in 0..hits {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = req.lines().next().unwrap_or_default().to_string();
                let auth = req
                    .lines()
                    .find_map(|l| {
                        l.strip_prefix("authorization: ")
                            .or_else(|| l.strip_prefix("Authorization: "))
                    })
                    .unwrap_or_default()
                    .to_string();
                seen.push((line, auth));
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
            seen
        });
        (origin, task)
    }

    #[tokio::test]
    async fn announcements_list_and_mark_read() {
        let (origin, seen) = mock_relay(
            r#"{"code":0,"message":"success","data":[{"id":18,"title":"t","content":"c","notify_mode":"popup","created_at":"2026-10-29T12:33:22+08:00"}]}"#,
            2,
        )
        .await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let list = c.announcements("acc").await.unwrap();
        assert_eq!(list[0]["id"], 18);
        assert_eq!(list[0]["notify_mode"], "popup");
        c.announcement_read("acc", 18).await.unwrap();
        let seen = seen.await.unwrap();
        assert_eq!(
            seen[0],
            (
                "GET /api/v1/announcements HTTP/1.1".into(),
                "Bearer acc".into()
            )
        );
        assert_eq!(
            seen[1],
            (
                "POST /api/v1/announcements/18/read HTTP/1.1".into(),
                "Bearer acc".into()
            )
        );
    }

    // Announcement covers are served by the relay; the webview may load images from it and nowhere else remote.
    #[test]
    fn csp_lets_relay_images_load() {
        let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let directive = |name: &str| {
            csp.split(';')
                .map(str::trim)
                .find(|d| d.starts_with(name))
                .unwrap()
                .to_string()
        };
        assert_eq!(
            directive("img-src"),
            "img-src 'self' data: https://api.cloudborne.cn https://cn.cloudborne.cn"
        );
        assert_eq!(
            directive("connect-src"),
            "connect-src 'self' ipc: http://ipc.localhost"
        );
    }

    #[test]
    fn relay_user_and_group_metadata_survive_ipc_and_legacy_defaults() {
        let user = json!({
            "id":9, "email":"a@example.org", "role":"user", "username":"a", "balance":2.5, "status":"active",
            "frozen_balance":0.5, "concurrency":4, "total_recharged":20.0, "rpm_limit":60,
            "is_partner":true, "partner_status":"active", "funding_mode":"partner",
            "managed_by_partner":true, "partner_display_name":"studio", "balance_notify_enabled":true,
            "balance_notify_threshold":2.0, "balance_notify_extra_emails":[{"email":"b@example.org","disabled":false}]
        });
        let decoded: User = serde_json::from_value(user.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), user);
        let legacy: User = serde_json::from_value(
            json!({"id":1, "email":"user", "balance_notify_extra_emails":null}),
        )
        .unwrap();
        assert!(
            legacy.balance_notify_extra_emails.is_empty()
                && legacy.balance_notify_threshold.is_none()
        );
        let group = json!({
            "id":1,"name":"G","description":"Group","platform":"openai","status":"active","rate_multiplier":1.0,
            "is_exclusive":true,"min_membership_tier":"gold","subscription_type":"standard",
            "model_allowlist":{"models":["a"]},"peak_rate_enabled":true,"peak_start":"10:00","peak_end":"12:00",
            "peak_rate_multiplier":2.0,"image_rate_independent":true,"image_rate_multiplier":0.25,
            "video_rate_independent":true,"video_rate_multiplier":1.5
        });
        let decoded: Group = serde_json::from_value(group.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), group);
    }

    #[tokio::test]
    async fn keys_paginate_beyond_one_thousand_and_respect_server_page_caps() {
        let mut pages = Vec::new();
        for page in 0..6 {
            let items: Vec<_> = (page * 200..((page + 1) * 200).min(1001))
                .map(|id| json!({"id":id,"extra":true}))
                .collect();
            pages.push(test_relay::ok(json!({"total":1001,"items":items})));
        }
        for id in [1, 2] {
            pages.push(test_relay::ok(
                json!({"total":2,"items":[{"id":id,"name":"n","key":"mock"}]}),
            ));
        }
        let (origin, seen) = test_relay::serve(pages).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let full = c.keys_full("test").await.unwrap();
        assert_eq!(full.len(), 1001);
        assert_eq!(full[1000]["extra"], true);
        assert_eq!(c.keys("test").await.unwrap()[1].id, 2);
        for (req, page) in seen.await.unwrap().iter().zip([1,2,3,4,5,6,1,2]) {
            assert!(req.starts_with(&format!("GET /api/v1/keys?page={page}&page_size=200 ")));
        }
    }

    #[tokio::test]
    async fn keys_fail_closed_on_non_advancing_pages() {
        let page = test_relay::ok(json!({"total":2,"items":[{"id":1}]}));
        let (origin, seen) = test_relay::serve(vec![page.clone(), page]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        assert!(matches!(c.keys_full("test").await, Err(Error::Api(_))));
        assert_eq!(seen.await.unwrap().len(), 2);
    }

    #[test]
    fn profile_role_defaults_to_empty() {
        let u: User = serde_json::from_value(json!({ "id": 1, "email": "a@b.c" })).unwrap();
        assert_eq!(u.role, "");
        let u: User =
            serde_json::from_value(json!({ "id": 1, "email": "a@b.c", "role": "admin" })).unwrap();
        assert_eq!(u.role, "admin");
    }

    #[test]
    fn login_needing_2fa() {
        let (o, t) = Client::finish_login(json!({
            "requires_2fa": true, "temp_token": "tmp", "user_email_masked": "a***@b.c"
        }))
        .unwrap();
        assert!(t.is_none());
        assert!(matches!(o, LoginOutcome::TwoFactor { ref temp_token, .. } if temp_token == "tmp"));
    }

    #[test]
    fn login_success() {
        let (o, t) = Client::finish_login(json!({
            "access_token": "acc", "refresh_token": "ref", "expires_in": 900, "token_type": "Bearer",
            "user": { "id": 7, "email": "a@b.c", "username": "a", "balance": 12.5, "status": "active" }
        }))
        .unwrap();
        assert_eq!(t.unwrap().refresh_token.as_deref(), Some("ref"));
        assert!(matches!(o, LoginOutcome::Done { ref user } if user.balance == 12.5));
    }
}
