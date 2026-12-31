//! Commands the UI calls. All config reads and writes happen here on the Rust
//! side; the UI only renders what comes back.

use serde::Serialize;
use serde_json::Value;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::agent;

use crate::state::{self, ToolKey};
use crate::api::{Group, PublicSettings, LoginOutcome, Method, UsageKind, User};
use crate::api::{AgentToken, AgentTokenAuditLogPage, CreateAgentTokenRequest, CreatedAgentToken, UpdateAgentTokenRequest};
use crate::desktop_auth::SharedDesktopAuth;
use crate::error::{Error, Result};
use crate::exports::{self, Export, ExportedFile};
use crate::install::{self, InstallStarted};
use crate::lang::tr;
use crate::mcp::{self, McpConnectResult, McpDisconnectResult, McpTool, McpToolStatus};
use crate::accounts::AccountInfo;
use crate::session::{Pending2fa, Session, StationSession, StationSwitchResult, SwitchOutcome};
use crate::tools::{self, detect, Connection, ConnectScope, ToolId};

fn custom_key_mask(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 4 { return "••••".into(); }
    format!("{}••••{}", chars.iter().take(2).collect::<String>(), chars.iter().rev().take(2).collect::<Vec<_>>().into_iter().rev().collect::<String>())
}

fn custom_key_records(s: &Session) -> Result<Vec<(agent::CustomApiKeyProfile, String)>> {
    let raw = s.device_store_get("agent.custom_keys.v1")?.unwrap_or_else(|| "[]".into());
    serde_json::from_str(&raw).map_err(|e| Error::Config(format!("Invalid custom key store: {e}")))
}

fn preset_models(provider: &str) -> Vec<String> {
    match provider.to_ascii_lowercase().as_str() {
        "anthropic" => vec!["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
        "gemini" => vec!["gemini-2.5-pro", "gemini-2.5-flash"],
        "deepseek" => vec!["deepseek-chat", "deepseek-reasoner"],
        "kimi" => vec!["kimi-k2.5", "kimi-for-coding"],
        "qwen" => vec!["qwen3-coder-plus", "qwen3-max"],
        "grok" => vec!["grok-4", "grok-3", "grok-code-fast-1"],
        "zhipu" => vec!["glm-5", "glm-4.7"],
        "minimax" => vec!["MiniMax-M2.5"],
        _ => vec![],
    }.into_iter().map(String::from).collect()
}

async fn probe_custom_models(s: &Session, base_url: &str, wire: agent::CustomWireProtocol, key: &str) -> Vec<String> {
    let url = match wire {
        agent::CustomWireProtocol::Gemini => agent::join_api_url(base_url, "/v1beta/models"),
        _ => agent::join_api_url(base_url, "/v1/models"),
    };
    let mut request = s.current().await.client.no_redirect_http().get(url).timeout(std::time::Duration::from_secs(6));
    request = match wire {
        agent::CustomWireProtocol::AnthropicMessages => request.header("x-api-key", key).header("anthropic-version", "2023-06-01"),
        agent::CustomWireProtocol::Gemini => request.header("x-goog-api-key", key),
        _ => request.bearer_auth(key).header("x-api-key", key),
    };
    let Ok(response) = request.send().await else { return vec![] };
    let Ok(body) = response.json::<serde_json::Value>().await else { return vec![] };
    body.get("data").or_else(|| body.get("models")).and_then(|v| v.as_array()).into_iter().flatten().filter_map(|v| {
        v.get("id").and_then(|x| x.as_str()).or_else(|| v.get("name").and_then(|x| x.as_str())).map(|id| id.strip_prefix("models/").unwrap_or(id).to_owned())
    }).filter(|id| tools::chat_model(id)).collect()
}

fn key_name(tool: ToolId) -> String {
    format!("Cloudborne Desktop · {}", tool.display_name())
}

#[tauri::command]
pub async fn network_config_get(s: State<'_, Session>) -> Result<crate::station::NetworkConfig> {
    Ok(s.current().await.client.network.clone())
}

#[tauri::command]
pub async fn network_config_set(s: State<'_, Session>, config: crate::station::NetworkConfig) -> Result<crate::station::NetworkConfig> {
    s.set_network(config).await
}

#[tauri::command]
pub async fn station_get(s: State<'_, Session>) -> Result<crate::station::StationInfo> {
    Ok(s.current().await.station.clone())
}

#[tauri::command]
pub async fn station_switch(
    s: State<'_, Session>,
    auth: State<'_, SharedDesktopAuth>,
    jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>,
    station: String,
) -> Result<StationSwitchResult> {
    agent::catalog::invalidate();
    jobs.cancel_all();
    let result = s.switch_station(&station, &auth).await;
    if result.is_ok() { agent::catalog::invalidate(); }
    result
}

#[tauri::command]
pub async fn service_status_v2(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.service_status_v2(&a).await }).await
}

#[tauri::command]
pub async fn membership_info(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.membership_info(&a).await }).await
}

#[tauri::command]
pub async fn membership_update_identity(s: State<'_, Session>, payload: Value) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.membership_update_identity(&a, payload).await }).await
}

#[tauri::command]
pub async fn membership_update_overdraft(s: State<'_, Session>, payload: Value) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.membership_update_overdraft(&a, payload).await }).await
}

#[tauri::command]
pub async fn payment_checkout_info(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.payment_checkout_info(&a).await }).await
}

#[tauri::command]
pub async fn payment_create_order(s: State<'_, Session>, payload: Value) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.payment_create_order(&a, payload).await }).await
}

#[tauri::command]
pub async fn payment_order_get(s: State<'_, Session>, id: i64) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.payment_order_get(&a, id).await }).await
}

#[tauri::command]
pub async fn payment_order_verify(s: State<'_, Session>, out_trade_no: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let out_trade_no = &out_trade_no;
    s.authed(|a| async move { c.payment_order_verify(&a, out_trade_no).await }).await
}

#[tauri::command]
pub async fn payment_order_resume(s: State<'_, Session>, id: i64, payload: Option<Value>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = payload.as_ref();
    s.authed(|a| async move { c.payment_order_resume(&a, id, payload).await }).await
}

#[tauri::command]
pub async fn payment_order_cancel(s: State<'_, Session>, id: i64) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.payment_order_cancel(&a, id).await }).await
}

#[tauri::command]
pub async fn payment_orders_list(s: State<'_, Session>, page: u32, page_size: u32, status: Option<String>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let status = status.as_deref();
    s.authed(|a| async move { c.payment_orders_list(&a, page, page_size, status).await }).await
}

#[tauri::command]
pub async fn payment_refund_request(s: State<'_, Session>, id: i64, reason: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let reason = &reason;
    s.authed(|a| async move { c.payment_refund_request(&a, id, reason).await }).await
}

#[tauri::command]
pub async fn payment_refund_eligible_providers(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.payment_refund_eligible_providers(&a).await }).await
}

#[tauri::command]
pub async fn usage_export_csv(
    s: State<'_, Session>, start_date: String, end_date: String, api_key_id: Option<i64>, timezone: String,
) -> Result<ExportedFile> {
    let bytes = {
        let s = s.current().await;
        let c = &s.client;
        let (start, end, zone) = (&start_date, &end_date, &timezone);
        s.authed(|a| async move { c.usage_export_csv(&a, start, end, api_key_id, zone).await }).await?
    };
    tauri::async_runtime::spawn_blocking(move || {
        exports::save(&exports::downloads()?, Export::Usage(&start_date, &end_date), &bytes)
    }).await.map_err(|e| Error::Other(e.to_string()))?
}

#[tauri::command]
pub async fn usage_monthly_statement_export(s: State<'_, Session>, month: String, timezone: String) -> Result<ExportedFile> {
    let bytes = {
        let s = s.current().await;
        let c = &s.client;
        let (month, zone) = (&month, &timezone);
        s.authed(|a| async move { c.usage_monthly_statement_export(&a, month, zone).await }).await?
    };
    tauri::async_runtime::spawn_blocking(move || {
        exports::save(&exports::downloads()?, Export::Statement(&month), &bytes)
    }).await.map_err(|e| Error::Other(e.to_string()))?
}

#[tauri::command]
pub async fn open_exported_file(app: AppHandle, path: String) -> Result<()> {
    let target = exports::validate_open(&exports::downloads()?, std::path::Path::new(&path))?;
    app.opener().open_path(target.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| Error::Other(e.to_string()))
}

#[tauri::command]
pub async fn usage_monthly_statement(s: State<'_, Session>, month: String, timezone: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let month = &month;
    let timezone = &timezone;
    s.authed(|a| async move { c.usage_monthly_statement(&a, month, timezone).await }).await
}

#[tauri::command]
pub async fn usage_errors(s: State<'_, Session>, query: Vec<(String, String)>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let query = &query;
    s.authed(|a| async move { c.usage_errors(&a, query).await }).await
}

#[tauri::command]
pub async fn usage_error_detail(s: State<'_, Session>, id: i64) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.usage_error_detail(&a, id).await }).await
}

#[tauri::command]
pub async fn profile_update(s: State<'_, Session>, payload: Value) -> Result<User> {
    let s = &*s.current().await;
    s.profile_update(&payload).await
}

#[tauri::command]
pub async fn password_change(s: State<'_, Session>, old_password: String, new_password: String, revoke_agent_tokens: Option<bool>) -> Result<Value> {
    let s = &*s.current().await;
    s.password_change(&old_password, &new_password, revoke_agent_tokens.unwrap_or(false)).await
}

#[tauri::command]
pub async fn notify_email_send_code(s: State<'_, Session>, email: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let email = &email;
    s.authed(|a| async move { c.notify_email_send_code(&a, email).await }).await
}

#[tauri::command]
pub async fn notify_email_verify(s: State<'_, Session>, email: String, code: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let email = &email;
    let code = &code;
    s.authed(|a| async move { c.notify_email_verify(&a, email, code).await }).await
}

#[tauri::command]
pub async fn notify_email_toggle(s: State<'_, Session>, email: String, disabled: bool) -> Result<User> {
    let s = &*s.current().await;
    let c = &s.client;
    let email = &email;
    s.authed(|a| async move { c.notify_email_toggle(&a, email, disabled).await }).await
}

#[tauri::command]
pub async fn notify_email_remove(s: State<'_, Session>, email: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let email = &email;
    s.authed(|a| async move { c.notify_email_remove(&a, email).await }).await
}

#[tauri::command]
pub async fn alert_webhooks_list(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.alert_webhooks_list(&a).await }).await
}

#[tauri::command]
pub async fn alert_webhook_create(s: State<'_, Session>, payload: Value) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.alert_webhook_create(&a, payload).await }).await
}

#[tauri::command]
pub async fn alert_webhook_update(s: State<'_, Session>, id: i64, payload: Value) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.alert_webhook_update(&a, id, payload).await }).await
}

#[tauri::command]
pub async fn alert_webhook_delete(s: State<'_, Session>, id: i64) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.alert_webhook_delete(&a, id).await }).await
}

#[tauri::command]
pub async fn alert_webhook_test(s: State<'_, Session>, id: i64) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.alert_webhook_test(&a, id).await }).await
}

#[tauri::command]
pub async fn alert_settings_update(s: State<'_, Session>, daily_spend_alert_threshold: Option<f64>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.alert_settings_update(&a, daily_spend_alert_threshold).await }).await
}

#[tauri::command]
pub async fn model_plaza(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    s.model_plaza().await
}

#[tauri::command]
pub async fn partner_overview(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.partner_overview(&a).await }).await
}

#[tauri::command]
pub async fn partner_commission_summary(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.partner_commission_summary(&a).await }).await
}

#[tauri::command]
pub async fn partner_commission_settlements(s: State<'_, Session>, page: u32, page_size: u32) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.partner_commission_settlements(&a, page, page_size).await }).await
}

#[tauri::command]
pub async fn partner_showcase(s: State<'_, Session>) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.partner_showcase(&a).await }).await
}

#[tauri::command]
pub async fn totp_step_up(s: State<'_, Session>, code: String) -> Result<Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let code = &code;
    s.authed(|a| async move { c.totp_step_up(&a, code).await }).await
}

/// Signs in with email and password. `remember` keeps the password (in the
/// same store as the tokens) so the account signs back in with one click.
async fn sign_in(s: &StationSession, email: &str, password: &str, remember: bool) -> Result<LoginOutcome> {
    let (outcome, tokens) = s.client.login(email.trim(), password).await?;
    let remember = remember.then(|| password.to_string());
    match (&outcome, tokens) {
        (LoginOutcome::TwoFactor { temp_token, .. }, _) => {
            *s.pending_2fa.lock().await = Some(Pending2fa { temp_token: temp_token.clone(), remember });
        }
        (LoginOutcome::Done { user }, Some(t)) => s.add(user, t, remember.as_deref()).await?,
        (LoginOutcome::Done { .. }, None) => return Err(Error::Api(tr("登录响应缺少令牌", "The sign-in response had no token").into())),
    }
    Ok(outcome)
}

#[tauri::command]
pub async fn login(s: State<'_, Session>, auth: State<'_, SharedDesktopAuth>, email: String, password: String, remember: Option<bool>) -> Result<LoginOutcome> {
    let s = &*s.current().await;
    auth.cancel();
    sign_in(s, &email, &password, remember.unwrap_or(false)).await
}

#[tauri::command]
pub async fn login_2fa(s: State<'_, Session>, auth: State<'_, SharedDesktopAuth>, code: String) -> Result<LoginOutcome> {
    let s = &*s.current().await;
    auth.cancel();
    let (temp, remember) = {
        let p = s.pending_2fa.lock().await;
        let p = p
            .as_ref()
            .ok_or_else(|| Error::Other(tr("两步验证已过期，请重新登录", "Two-step verification expired. Please sign in again.").into()))?;
        (p.temp_token.clone(), p.remember.clone())
    };
    let (outcome, tokens) = s.client.login_2fa(&temp, code.trim()).await?;
    if let (LoginOutcome::Done { user }, Some(t)) = (&outcome, tokens) {
        s.add(user, t, remember.as_deref()).await?;
        *s.pending_2fa.lock().await = None;
    }
    Ok(outcome)
}

#[derive(Serialize)]
pub struct PublicSettingsResponse {
    pub reachable: bool,
    pub region_blocked: bool,
    pub origin: String,
    pub station: crate::station::StationInfo,
    #[serde(flatten)]
    pub settings: PublicSettings,
}

impl PublicSettingsResponse {
    async fn probe(s: &StationSession) -> Self {
        let settings = s.client.public_settings().await;
        Self {
            reachable: settings.is_ok(),
            region_blocked: matches!(&settings, Err(Error::Coded { code, .. }) if code == "IP_BLOCKED"),
            origin: s.client.origin().to_owned(),
            station: s.station.clone(),
            settings: settings.unwrap_or_default(),
        }
    }
}

#[derive(Serialize)]
pub struct AuthCapabilities {
    pub passkey_enabled: bool,
    pub origin: String,
    pub reachable: bool,
    pub region_blocked: bool,
    pub station: crate::station::StationInfo,
}

impl AuthCapabilities {
    async fn probe(s: &StationSession) -> Self {
        let response = PublicSettingsResponse::probe(s).await;
        Self {
            passkey_enabled: response.settings.passkey_enabled,
            origin: response.origin,
            reachable: response.reachable,
            region_blocked: response.region_blocked,
            station: response.station,
        }
    }
}

#[tauri::command]
pub async fn public_settings(s: State<'_, Session>) -> Result<PublicSettingsResponse> {
    Ok(PublicSettingsResponse::probe(&*s.current().await).await)
}

#[tauri::command]
pub async fn auth_capabilities(s: State<'_, Session>) -> Result<AuthCapabilities> {
    Ok(AuthCapabilities::probe(&*s.current().await).await)
}

#[tauri::command]
pub async fn passkey_login_start(
    app: AppHandle,
    s: State<'_, Session>,
    auth: State<'_, SharedDesktopAuth>,
    lang: Option<String>,
) -> Result<User> {
    let (session, attempt) = {
        let current = s.current().await;
        (current.clone(), auth.begin(lang.as_deref()))
    };
    let user = attempt
        .sign_in(&session, |url| {
            app.opener()
                .open_url(String::from(url), None::<&str>)
                .map_err(|_| {
                    Error::Other(tr(
                        "无法打开系统浏览器，请重试",
                        "Could not open the system browser. Please try again.",
                    ).into())
                })
        })
        .await?;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(user)
}

#[tauri::command]
pub fn passkey_login_cancel(auth: State<'_, SharedDesktopAuth>) -> Result<()> {
    auth.cancel();
    Ok(())
}

/// Signs the current account out; it stays in the saved list. Returns the
/// account that took over, or null when none is signed in (the UI shows the
/// login page).
#[tauri::command]
pub async fn logout(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>,
) -> Result<Option<User>> {
    agent::catalog::invalidate();
    let s = &*s.current().await;
    s.logout(|id| {
        let owner = owner_for(s, id);
        runs.clear_owner(&owner);
        jobs.cancel_owner(&owner);
    }).await?;
    let result = current_user(s).await;
    if result.is_ok() { agent::catalog::invalidate(); }
    result
}

#[tauri::command]
pub async fn me(s: State<'_, Session>) -> Result<Option<User>> {
    let s = &*s.current().await;
    current_user(s).await
}

async fn current_user(s: &StationSession) -> Result<Option<User>> {
    let Some(id) = s.active().await else { return Ok(None) };
    match s.profile(id).await {
        Ok(u) => Ok(Some(u)),
        Err(Error::Unauthorized) => Ok(None),
        Err(e) => Err(e),
    }
}

// ---- Accounts ----

#[tauri::command]
pub async fn accounts_list(s: State<'_, Session>) -> Result<Vec<AccountInfo>> {
    let s = &*s.current().await;
    Ok(s.list().await)
}

/// Makes a saved account active: `{ kind: "done", user }`. A signed-out
/// account with a remembered password signs in with it, which may need a 2FA
/// code next (`{ kind: "two_factor" }`). Otherwise `{ kind: "signed_out",
/// email }`: it needs its password typed again.
#[tauri::command]
pub async fn account_switch(
    s: State<'_, Session>,
    auth: State<'_, SharedDesktopAuth>,
    jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>,
    user_id: i64,
) -> Result<SwitchOutcome> {
    agent::catalog::invalidate();
    jobs.cancel_all();
    let s = &*s.current().await;
    auth.cancel();
    let out = s.switch(user_id).await?;
    let SwitchOutcome::SignedOut { .. } = out else { return Ok(out) };
    let Some((email, password)) = s.saved_login(user_id).await else { return Ok(out) };
    *s.pending_2fa.lock().await = None;
    match sign_in(s, &email, &password, true).await {
        Ok(LoginOutcome::Done { user }) => { agent::catalog::invalidate(); Ok(SwitchOutcome::Done { user }) },
        Ok(LoginOutcome::TwoFactor { email_masked, .. }) => Ok(SwitchOutcome::TwoFactor { email_masked }),
        // The password was changed since it was remembered.
        Err(Error::Api(m)) if m == crate::api::bad_credentials() => {
            s.forget_password(user_id).await;
            Ok(SwitchOutcome::SignedOut { email })
        }
        Err(e) => Err(e),
    }
}

/// The UI is about to show the login page to add an account; the current one
/// stays active until a login finishes. Drops a half-done 2FA step.
#[tauri::command]
pub async fn account_add_begin(s: State<'_, Session>, auth: State<'_, SharedDesktopAuth>) -> Result<Vec<AccountInfo>> {
    let s = &*s.current().await;
    auth.cancel();
    *s.pending_2fa.lock().await = None;
    Ok(s.list().await)
}

/// Signs a saved account out on the relay and forgets it, with its remembered
/// password. Returns the active account afterwards, null when none is signed in.
#[tauri::command]
pub async fn account_remove(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>,
    user_id: i64,
) -> Result<Option<User>> {
    agent::catalog::invalidate();
    let s = &*s.current().await;
    s.remove(user_id, |id| {
        let owner = owner_for(s, id);
        runs.clear_owner(&owner);
        jobs.cancel_owner(&owner);
    }).await?;
    current_user(s).await
}

#[tauri::command]
pub async fn agent_tokens_list(s: State<'_, Session>) -> Result<Vec<AgentToken>> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.agent_tokens_list(&a).await }).await
}

#[tauri::command]
pub async fn agent_token_create(s: State<'_, Session>, req: CreateAgentTokenRequest) -> Result<CreatedAgentToken> {
    let s = &*s.current().await;
    let c = &s.client;
    let req = &req;
    s.authed(|a| async move { c.agent_token_create(&a, req).await }).await
}

#[tauri::command]
pub async fn agent_token_update(s: State<'_, Session>, id: i64, req: UpdateAgentTokenRequest) -> Result<AgentToken> {
    let s = &*s.current().await;
    let c = &s.client;
    let req = &req;
    s.authed(|a| async move { c.agent_token_update(&a, id, req).await }).await
}

#[tauri::command]
pub async fn agent_token_revoke(s: State<'_, Session>, id: i64) -> Result<()> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.agent_token_revoke(&a, id).await }).await
}

#[tauri::command]
pub async fn agent_token_audit_logs(
    s: State<'_, Session>,
    id: i64,
    page: Option<i64>,
    page_size: Option<i64>,
) -> Result<AgentTokenAuditLogPage> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move {
        c.agent_token_audit_logs(&a, id, page.unwrap_or(1), page_size.unwrap_or(20)).await
    }).await
}

#[tauri::command]
pub async fn mcp_tools_status() -> Result<Vec<McpToolStatus>> {
    mcp::statuses(&tools::home_dir())
}

#[tauri::command]
pub async fn mcp_connect_tool(
    s: State<'_, Session>,
    tool: String,
    preset: String,
    expires_in_days: Option<i32>,
) -> Result<McpConnectResult> {
    let s = &*s.current().await;
    let tool = McpTool::from_id(&tool)?;
    mcp::connect_tool(s, &tools::home_dir(), tool, &preset, expires_in_days).await
}

#[tauri::command]
pub async fn mcp_disconnect_tool(s: State<'_, Session>, tool: String, revoke_token: bool) -> Result<McpDisconnectResult> {
    let s = &*s.current().await;
    let tool = McpTool::from_id(&tool)?;
    mcp::disconnect_tool(s, &tools::home_dir(), tool, revoke_token).await
}

#[derive(Serialize)]
pub struct ToolStatus {
    id: ToolId,
    name: &'static str,
    installed: bool,
    location: Option<String>,
    connected: bool,
    supports_cli: bool,
    supports_desktop: bool,
    cli_installed: bool,
    desktop_installed: bool,
    cli_location: Option<String>,
    desktop_location: Option<String>,
    cli_connected: bool,
    desktop_connected: bool,
    env_warning: Option<String>,
    /// Set when the config file exists but cannot be parsed.
    error: Option<String>,
}

#[tauri::command]
pub async fn tool_backups_info() -> Result<crate::backups::ToolBackupsInfo> {
    tauri::async_runtime::spawn_blocking(|| crate::backups::info(&tools::home_dir()))
        .await.map_err(|e| Error::Other(e.to_string()))?
}

#[tauri::command]
pub async fn tool_backups_prune(keep_per_file: Option<usize>) -> Result<crate::backups::ToolBackupsPruneResult> {
    tauri::async_runtime::spawn_blocking(move || crate::backups::prune(&tools::home_dir(), keep_per_file))
        .await.map_err(|e| Error::Other(e.to_string()))?
}

#[tauri::command]
pub async fn tools_status() -> Result<Vec<ToolStatus>> {
    let home = tools::home_dir();
    Ok(ToolId::ALL
        .into_iter()
        .map(|id| {
            let cli_location = detect::locate_cli(id, &home).map(|p| p.display().to_string());
            let desktop_location = detect::locate_desktop(id, &home).map(|p| p.display().to_string());
            let location = cli_location.clone().or_else(||desktop_location.clone());
            let ((cli_connected,desktop_connected), error) = match tools::surfaces(id, &home) {
                Ok(c) => (c, None),
                Err(e) => {
                    let cli = tools::scoped_status(id, &home, ConnectScope::Cli).unwrap_or_default().0;
                    let desktop = id.desktop() && tools::scoped_status(id, &home, ConnectScope::Desktop).unwrap_or_default().1;
                    ((cli, desktop), Some(e.to_string()))
                },
            };
            ToolStatus {
                id, name: id.display_name(), installed: location.is_some(), location,
                connected: cli_connected || desktop_connected, error, supports_cli: true,
                supports_desktop: id.desktop(), cli_installed: cli_location.is_some(), desktop_installed: desktop_location.is_some(),
                cli_location, desktop_location, cli_connected, desktop_connected, env_warning: env_warning(id),
            }
        })
        .collect())
}

#[derive(Debug, Serialize)]
pub struct GroupChoice {
    #[serde(flatten)]
    group: Group,
}

fn apply_own_rates(groups: Vec<Group>, own: &std::collections::HashMap<i64, f64>) -> Vec<Group> {
    groups
        .into_iter()
        .filter(|g| g.status.is_empty() || g.status == "active")
        .map(|mut g| {
            if let Some(&r) = own.get(&g.id) {
                if r > 0.0 {
                    g.rate_multiplier = r;
                }
            }
            g
        })
        .collect()
}

fn select_groups_for(
    groups: Vec<Group>,
    own: &std::collections::HashMap<i64, f64>,
    tool: ToolId,
) -> Vec<GroupChoice> {
    let mut out: Vec<Group> = apply_own_rates(groups, own)
        .into_iter()
        .filter(|g| tool.platforms().contains(&g.platform.as_str()))
        .collect();
    out.sort_by_key(|g| tool.platforms().iter().position(|p| *p == g.platform).unwrap_or(usize::MAX));
    out.into_iter().map(|group| GroupChoice { group }).collect()
}

/// Per-user group multipliers. Falls back to empty only for older relays that
/// lack `/api/v1/groups/rates` (`Error::Api`), while propagating auth, network,
/// and 5xx failures so callers do not silently render raw group defaults.
async fn fetch_own_group_rates(s: &StationSession) -> Result<std::collections::HashMap<i64, f64>> {
    let c = &s.client;
    match s.authed(|a| async move { c.group_rates(&a).await }).await {
        Ok(own) => Ok(own),
        Err(Error::Api(_)) => Ok(std::collections::HashMap::new()),
        Err(e) => Err(e),
    }
}

async fn fetch_groups_for(s: &StationSession, tool: ToolId) -> Result<Vec<GroupChoice>> {
    let c = &s.client;
    let all = s.authed(|a| async move { c.groups(&a).await }).await?;
    let own = fetch_own_group_rates(s).await?;
    Ok(select_groups_for(all, &own, tool))
}

/// Groups this account can use for `tool`, preferred platform first, with this
/// account's own rate multiplier applied where it has one.
#[tauri::command]
pub async fn groups_for(s: State<'_, Session>, tool: ToolId) -> Result<Vec<GroupChoice>> {
    let s = &*s.current().await;
    fetch_groups_for(s, tool).await
}

fn env_warning(tool: ToolId) -> Option<String> {
    if std::env::var_os("CLOUDBORNE_HOME").is_some() { return None; }
    let vars: Vec<_> = tools::conflicts(tool).iter().copied().filter(|name| std::env::var_os(name).is_some()).collect();
    (!vars.is_empty()).then(|| format!("{}: {}", tr("当前进程仍有可能覆盖配置的变量", "Process environment may override settings"), vars.join(", ")))
}

#[derive(Serialize)]
pub struct ConnectResult {
    backups: Vec<String>,
    models: usize,
    verified: bool,
    connected_surfaces: Vec<String>,
    restart_hint: Option<String>,
    warning: Option<String>,
}

fn compatible_catalog(tool: ToolId, mut models: Vec<String>) -> Result<Vec<String>> {
    models.retain(|m| {
        let vendor = tools::vendor(m);
        tools::chat_model(m) && (vendor.is_empty() || tool.platforms().contains(&vendor))
    });
    if tool == ToolId::Pi || tool == ToolId::Dsh {
        models.sort_by_key(|id| tools::vendor(id) != "deepseek");
    }
    if models.is_empty() || (tool == ToolId::Codex && tools::codex::best_model(&models).is_none()) {
        return Err(Error::Api(tools::no_models(tool.display_name())));
    }
    Ok(models)
}

async fn connection(s: &StationSession, uid: i64, tool: ToolId, group_id: Option<i64>, api_key_id: Option<i64>) -> Result<(Connection, ToolKey)> {
    let c = &s.client;
    let keys = s.authed_as(uid, |a| async move { c.keys(&a).await }).await?;
    let key = match (group_id, api_key_id) {
        (None, Some(id)) => keys.into_iter().find(|k| k.id == id && k.status == "active")
            .ok_or_else(|| Error::Api(tr("密钥不存在或已停用", "Key missing or inactive").into()))?,
        (Some(group), None) => {
            let name = key_name(tool);
            match keys.into_iter().find(|k| k.name == name && k.group_id == Some(group) && k.status == "active") {
                Some(k) => k,
                None => {
                    let name = &name;
                    let key = s.authed_as(uid, |a| async move { c.create_key(&a, name, group).await }).await?;
                    agent::catalog::invalidate_for(c.origin(), uid);
                    key
                }
            }
        }
        _ => return Err(Error::Other("Specify exactly one of groupId or apiKeyId".into())),
    };
    let models = compatible_catalog(tool, c.probe_models(&key.key, tool == ToolId::Antigravity).await?)?;
    let mut platform = tools::vendor(&models[0]).to_owned();
    if platform.is_empty() && tool == ToolId::Pi {
        if let Some(id) = key.group_id {
            let groups = s.authed_as(uid, |a| async move { c.groups(&a).await }).await?;
            platform = groups.into_iter().find(|g| g.id == id).map(|g| g.platform).unwrap_or_default();
        }
    }
    let owner = ToolKey { origin: c.origin().into(), user_id: uid, id: key.id, managed: api_key_id.is_none() };
    Ok((Connection { origin: c.origin().into(), api_key: key.key, models, platform }, owner))
}

// Keep post-write probes serialized with disconnects. The synchronous
// config lock is released during I/O so MCP edits can still advance.
static CONNECT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn links(tool: ToolId, scope: ConnectScope) -> Vec<(&'static str,String)> {
    let mut out = vec![];
    if scope.cli() { out.push(("cli", format!("{tool:?}.cli"))); }
    if scope.desktop() && tool.desktop() { out.push(("desktop", format!("{tool:?}.desktop"))); }
    out
}

#[tauri::command]
pub async fn connect_tool(s: State<'_, Session>, tool: ToolId, group_id: Option<i64>, api_key_id: Option<i64>, scope: Option<ConnectScope>) -> Result<ConnectResult> {
    let s = &*s.current().await;
    connect_at(s, &tools::home_dir(), tool, group_id, api_key_id, scope.unwrap_or_default()).await
}

async fn connect_at(s: &StationSession, home: &std::path::Path, tool: ToolId, group_id: Option<i64>, api_key_id: Option<i64>, scope: ConnectScope) -> Result<ConnectResult> {
    let _guard = CONNECT_LOCK.lock().await;
    let targets = links(tool, scope);
    if targets.is_empty() { return Err(Error::Config("CLI only".into())); }
    let uid = s.active_identified().await?;
    let (conn, owner) = connection(s, uid, tool, group_id, api_key_id).await?;
    if s.active().await != Some(uid) { return Err(Error::Unauthorized); }
    let pending = tools::Pending::start(tool, home, scope, &conn)?;
    let verification = async {
        tools::verify_files(tool, home, scope, &conn)?;
        let ids = compatible_catalog(tool, s.client.probe_models(&conn.api_key, tool == ToolId::Antigravity).await?)?;
        if tool == ToolId::Codex && tools::codex::best_model(&conn.models).is_some_and(|id| !ids.iter().any(|m| m==id)){
            return Err(Error::Api("Configured GPT model unavailable".into()));
        }
        if s.active().await != Some(uid) { return Err(Error::Unauthorized); }
        Ok(())
    }.await;
    if let Err(error) = verification {
        pending.rollback()?;
        return Err(error);
    }
    let backups = pending.finish(&conn, |st| {
        let actual = shared_links(tool, home)?.unwrap_or_else(|| targets.clone());
        for (_, name) in actual {
            st.tool_keys.insert(name, owner.clone());
        }
        Ok(())
    })?;
    Ok(ConnectResult {
        backups: backups.iter().map(|p| p.display().to_string()).collect(),
        models: conn.models.len(), verified: true,
        connected_surfaces: targets.into_iter().map(|(surface,_)|surface.to_owned()).collect(),
        restart_hint: Some(tr("请完全退出并重新打开工具和终端", "Quit and reopen the tool and terminal").into()),
        warning: env_warning(tool),
    })
}

// Codex uses one provider for both clients. On Windows, both Antigravity
// surfaces read the same HKCU environment. v1 may have no tool_keys record.
fn shared_links(tool: ToolId, home: &std::path::Path) -> Result<Option<Vec<(&'static str, String)>>> {
    if tool != ToolId::Codex && !(cfg!(windows) && tool == ToolId::Antigravity) {
        return Ok(None);
    }
    let (cli, desktop) = tools::surfaces(tool, home)?;
    let mut active = links(tool, ConnectScope::All);
    active.retain(|(surface, _)| if *surface == "cli" { cli } else { desktop });
    Ok(Some(active))
}

#[derive(Serialize, Debug, PartialEq)]
pub struct DisconnectResult {
    pub backups: Vec<String>,
    pub key_deleted: bool,
}

#[tauri::command]
pub async fn disconnect_tool(s: State<'_, Session>, tool: ToolId, delete_key: bool, scope: Option<ConnectScope>) -> Result<DisconnectResult> {
    let s = &*s.current().await;
    disconnect_at(s, &tools::home_dir(), tool, delete_key, scope.unwrap_or_default()).await
}

async fn disconnect_at(s: &StationSession, home: &std::path::Path, tool: ToolId, delete_key: bool, scope: ConnectScope) -> Result<DisconnectResult> {
    let _guard = CONNECT_LOCK.lock().await;
    let backups = tools::apply(tool, home, scope, None)?;
    let removed = {
        let _config = state::lock_config()?;
        let mut st = state::load(home)?;
        let retained = shared_links(tool, home)?.unwrap_or_default();
        let mut removed = vec![];
        for (_, name) in links(tool, scope) {
            if let Some(k) = st.tool_keys.remove(&name) {
                for (_, sibling) in &retained {
                    st.tool_keys.entry(sibling.clone()).or_insert_with(|| k.clone());
                }
                if k.managed && retained.is_empty() && !removed.contains(&k) {
                    removed.push(k);
                }
            }
        }
        removed.retain(|k| !st.tool_keys.values().any(|other|
            other.user_id == k.user_id && other.origin == k.origin && other.id == k.id));
        state::save(home, &st)?;
        removed
    };
    let mut key_deleted = false;
    if delete_key && !removed.is_empty() && s.is_logged_in().await {
        let uid = s.active_identified().await?;
        let c = &s.client;
        for k in removed.into_iter().filter(|k| k.origin==c.origin() && k.user_id==uid) {
            s.authed_as(uid, |a| async move { c.delete_key(&a, k.id).await }).await?;
            agent::catalog::invalidate_for(c.origin(), uid);
            key_deleted = true;
        }
    }
    Ok(DisconnectResult {
        backups: backups.iter().map(|p| p.display().to_string()).collect(),
        key_deleted,
    })
}

#[derive(Serialize, Debug, PartialEq)]
pub struct PlatformRate {
    platform: String,
    rate: f64,
}

/// The lowest multiplier this account pays on each platform, its own rate
/// taking precedence over the group's.
pub fn best_rates(groups: &[Group], own: &std::collections::HashMap<i64, f64>) -> Vec<PlatformRate> {
    let mut best: Vec<PlatformRate> = vec![];
    for g in groups.iter().filter(|g| g.status.is_empty() || g.status == "active") {
        let rate = own.get(&g.id).copied().unwrap_or(g.rate_multiplier);
        if rate <= 0.0 {
            continue;
        }
        match best.iter_mut().find(|b| b.platform == g.platform) {
            Some(b) if rate < b.rate => b.rate = rate,
            Some(_) => {}
            None => best.push(PlatformRate { platform: g.platform.clone(), rate }),
        }
    }
    best
}

/// Used when the relay admin has not set an exchange rate.
const DEFAULT_CNY_PER_USD: f64 = 7.2;

#[derive(Serialize)]
pub struct Rates {
    cny_per_usd: f64,
    rates: Vec<PlatformRate>,
}

#[tauri::command]
pub async fn rates(s: State<'_, Session>) -> Result<Rates> {
    let s = &*s.current().await;
    let c = &s.client;
    let groups = s.authed(|a| async move { c.groups(&a).await }).await?;
    let own = fetch_own_group_rates(s).await?;
    let cny = s.authed(|a| async move { c.cny_per_usd(&a).await }).await.unwrap_or(0.0);
    Ok(Rates {
        cny_per_usd: if cny > 0.0 { cny } else { DEFAULT_CNY_PER_USD },
        rates: best_rates(&groups, &own),
    })
}

/// Reads the account's usage from the relay: totals, or the trend and
/// per-model breakdown.
#[tauri::command]
pub async fn usage(s: State<'_, Session>, kind: UsageKind, query: Vec<(String, String)>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| {
        let q = query.clone();
        async move { c.usage(&a, kind, &q).await }
    })
    .await
}

/// The account's API keys as id → name, so the usage page can name the tool
/// behind each request.
#[tauri::command]
pub async fn usage_keys(s: State<'_, Session>) -> Result<Vec<UsageKey>> {
    let s = &*s.current().await;
    let c = &s.client;
    let keys = s.authed(|a| async move { c.keys(&a).await }).await?;
    Ok(keys.into_iter().map(|k| UsageKey { tool: tool_of_key(&k.name), id: k.id, name: k.name }).collect())
}

#[derive(Serialize)]
pub struct UsageKey {
    id: i64,
    name: String,
    /// Set when the desktop client created this key for one of its tools.
    tool: Option<ToolId>,
}

fn tool_of_key(name: &str) -> Option<ToolId> {
    ToolId::ALL.into_iter().find(|t| key_name(*t) == name)
}

// ---- API keys ----

/// Every key on the account as the relay sends it, plus `today_cost`,
/// `week_cost` (last 7 days) and `tool` when this client made it for a tool.
#[tauri::command]
pub async fn keys_list(s: State<'_, Session>) -> Result<Vec<serde_json::Value>> {
    let s = &*s.current().await;
    let c = &s.client;
    let keys = s.authed(|a| async move { c.keys_full(&a).await }).await?;
    let ids: Vec<i64> = keys.iter().filter_map(|k| k.get("id")?.as_i64()).collect();
    let ids = &ids;
    // Spend is extra; the list still shows if it fails.
    let costs = s.authed(|a| async move { c.key_costs(&a, ids).await }).await.unwrap_or_default();
    Ok(keys
        .into_iter()
        .map(|mut k| {
            let cost = k.get("id").and_then(|v| v.as_i64()).and_then(|id| costs.get(&id)).copied().unwrap_or_default();
            let tool = k.get("name").and_then(|v| v.as_str()).and_then(tool_of_key);
            k.insert("today_cost".into(), cost.today_actual_cost.into());
            k.insert("week_cost".into(), cost.total_actual_cost.into());
            k.insert("tool".into(), serde_json::to_value(tool).unwrap_or_default());
            serde_json::Value::Object(k)
        })
        .collect())
}

/// Groups a new key can use, each with this account's own rate where it has one.
#[tauri::command]
pub async fn key_groups(s: State<'_, Session>) -> Result<Vec<Group>> {
    let s = &*s.current().await;
    let c = &s.client;
    let groups = s.authed(|a| async move { c.groups(&a).await }).await?;
    let own = fetch_own_group_rates(s).await?;
    Ok(apply_own_rates(groups, &own))
}

#[tauri::command]
pub async fn omni_key_create(s: State<'_, Session>, name: Option<String>) -> Result<Value> {
    let s = &*s.current().await;
    let uid = s.active_identified().await?;
    let c = &s.client;
    agent::catalog::invalidate_for(c.origin(), uid);
    let name = name.as_deref();
    let result = s.authed_as(uid, |a| async move { c.omni_key_create(&a, name).await }).await;
    if result.is_ok() { agent::catalog::invalidate_for(c.origin(), uid); }
    result
}

#[tauri::command]
pub async fn key_create(s: State<'_, Session>, body: serde_json::Value) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let uid = s.active_identified().await?;
    let c = &s.client;
    agent::catalog::invalidate_for(c.origin(), uid);
    let body = &body;
    let result = s.authed_as(uid, |a| async move { c.create_key_with(&a, body).await }).await;
    if result.is_ok() { agent::catalog::invalidate_for(c.origin(), uid); }
    result
}

#[tauri::command]
pub async fn key_update(s: State<'_, Session>, id: i64, body: serde_json::Value) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let uid = s.active_identified().await?;
    let c = &s.client;
    agent::catalog::invalidate_for(c.origin(), uid);
    let body = &body;
    let result = s.authed_as(uid, |a| async move { c.update_key(&a, id, body).await }).await;
    if result.is_ok() { agent::catalog::invalidate_for(c.origin(), uid); }
    result
}

#[tauri::command]
pub async fn key_delete(s: State<'_, Session>, id: i64) -> Result<()> {
    let s = &*s.current().await;
    let uid = s.active_identified().await?;
    let c = &s.client;
    agent::catalog::invalidate_for(c.origin(), uid);
    let result = s.authed_as(uid, |a| async move { c.delete_key(&a, id).await }).await;
    if result.is_ok() { agent::catalog::invalidate_for(c.origin(), uid); }
    result
}

/// Model ids a key can call, for the usage examples.
#[tauri::command]
pub async fn key_models(s: State<'_, Session>, key: String) -> Result<Vec<String>> {
    let s = &*s.current().await;
    s.client.models(&key).await
}

/// Hands a key to CC Switch through its import link.
#[tauri::command]
pub fn open_ccswitch(url: String) -> Result<()> {
    if !url.starts_with("ccswitch://v1/import?") {
        return Err(Error::Other("not a CC Switch import link".into()));
    }
    tauri_plugin_opener::open_url(&url, None::<&str>)
        .map_err(|_| Error::Other(tr("没有找到 CC Switch，请先安装", "CC Switch was not found. Install it first.").into()))
}

// ---- Service status ----

/// The relay's status probes as it sends them: `{ items: [...] }`.
#[tauri::command]
pub async fn service_status(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.monitors(&a).await }).await
}

// ---- Lucky draw ----

/// The chest activity as this account sees it: window, chests owned, earn
/// progress, buying, prize names, today's results and running perks.
#[tauri::command]
pub async fn lottery_status(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.lottery(&a).await }).await
}

/// Opens `count` chests (1..10, default 1). The relay picks the prizes;
/// returns `{ draws, draw, status }`.
#[tauri::command]
pub async fn lottery_open(s: State<'_, Session>, count: Option<u32>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let count = count.unwrap_or(1).clamp(1, 10);
    let c = &s.client;
    s.authed(|a| async move { c.lottery_open(&a, count).await }).await
}

/// Buys `count` chests with balance; returns `{ bought, status }`.
#[tauri::command]
pub async fn lottery_buy(s: State<'_, Session>, count: u32) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.lottery_buy(&a, count).await }).await
}

// ---- Redeem codes ----

/// Redeems a code for balance, concurrency or a subscription; returns the
/// relay's record of the code (`type`, `value`, ...).
#[tauri::command]
pub async fn redeem(s: State<'_, Session>, code: String) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let code = code.trim().to_string();
    if code.is_empty() {
        return Err(Error::Api(tr("请输入礼品卡码或兑换码", "Enter a gift card code").into()));
    }
    let c = &s.client;
    let code = &code;
    s.authed(|a| async move { c.redeem(&a, code).await }).await
}

#[tauri::command]
pub async fn gift_cards_mine(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.gift_cards_mine(&a).await }).await
}

#[tauri::command]
pub async fn gift_card_claim(s: State<'_, Session>, payload: serde_json::Value) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.gift_card_claim(&a, payload).await }).await
}

#[tauri::command]
pub async fn gift_card_update(s: State<'_, Session>, id: i64, payload: serde_json::Value) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    let payload = &payload;
    s.authed(|a| async move { c.gift_card_update(&a, id, payload).await }).await
}

#[tauri::command]
pub async fn gift_card_rotate_share(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.gift_card_rotate_share(&a, id).await }).await
}

/// This account's redeemed codes and balance changes, newest first.
#[tauri::command]
pub async fn redeem_history(s: State<'_, Session>, page: u32, page_size: u32) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.redeem_history(&a, page, page_size).await }).await
}

/// This account's time-limited token packs (active, used up and expired), newest first.
#[tauri::command]
pub async fn token_packs(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.token_packs(&a).await }).await
}

// ---- Transfers and invites ----

/// Sends `amount` of this account's balance to another account; returns
/// `{ amount, balance, recipient }` with the recipient masked.
#[tauri::command]
pub async fn transfer(s: State<'_, Session>, recipient: String, amount: f64, password: String) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let recipient = recipient.trim().to_string();
    if recipient.is_empty() {
        return Err(Error::Api(tr("请输入收款人的邮箱或用户名", "Enter the recipient's email or username").into()));
    }
    if !(amount.is_finite() && amount >= 10.0) {
        return Err(Error::Api(tr("转账金额至少 $10", "Transfer at least $10").into()));
    }
    if password.is_empty() {
        return Err(Error::Api(tr("请输入登录密码", "Enter your password").into()));
    }
    let c = &s.client;
    let (recipient, password) = (&recipient, &password);
    s.authed(|a| async move { c.transfer(&a, recipient, amount, password).await }).await
}

#[tauri::command]
pub async fn invites(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.invites(&a).await }).await
}

#[tauri::command]
pub async fn invite_create(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.invite_create(&a).await }).await
}

#[tauri::command]
pub async fn invite_revoke(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.invite_revoke(&a, id).await }).await
}

// ---- Announcements ----

#[tauri::command]
pub async fn announcements(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.announcements(&a).await }).await
}

#[tauri::command]
pub async fn announcement_read(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let c = &s.client;
    s.authed(|a| async move { c.announcement_read(&a, id).await }).await
}

// ---- Admin (ops origin) ----

type Query = Vec<(String, String)>;

async fn admin_call(s: &StationSession, method: Method, path: &str, query: Query, body: Option<serde_json::Value>) -> Result<serde_json::Value> {
    let c = &s.client;
    let (query, body) = (&query, body.as_ref());
    s.authed(|a| async move { c.admin(&a, method, path, query, body).await }).await
}

fn q(pairs: &[(&str, &str)]) -> Query {
    pairs.iter().filter(|(_, v)| !v.is_empty()).map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

/// Today's totals, today's per-model split and the trend over `start..=end`,
/// all in `timezone`.
#[tauri::command]
pub async fn admin_overview(s: State<'_, Session>, today: String, start: String, timezone: String) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let trend_q = q(&[("start_date", &start), ("end_date", &today), ("timezone", &timezone), ("granularity", "day")]);
    let models_q = q(&[("start_date", &today), ("end_date", &today), ("timezone", &timezone)]);
    let (stats, trend, models) = tokio::try_join!(
        admin_call(s, Method::Get, "/dashboard/stats", vec![], None),
        admin_call(s, Method::Get, "/dashboard/trend", trend_q, None),
        admin_call(s, Method::Get, "/dashboard/models", models_q, None),
    )?;
    Ok(serde_json::json!({
        "stats": stats,
        "trend": trend.get("trend").cloned().unwrap_or_default(),
        "models": models.get("models").cloned().unwrap_or_default(),
    }))
}

/// One page of users, each with `today_cost` and `month_cost` (last 30 days)
/// added from the batch usage endpoint.
#[tauri::command]
pub async fn admin_users(
    s: State<'_, Session>,
    page: u32,
    page_size: u32,
    search: String,
    sort_by: String,
    sort_order: String,
) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let (page, size) = (page.max(1).to_string(), page_size.clamp(1, 100).to_string());
    let query = q(&[
        ("page", &page),
        ("page_size", &size),
        ("search", search.trim()),
        ("sort_by", sort_by.trim()),
        ("sort_order", sort_order.trim()),
    ]);
    let mut list = admin_call(s, Method::Get, "/users", query, None).await?;
    let ids: Vec<i64> = list
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|u| u.get("id")?.as_i64()).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok(list);
    }
    // Spend is extra; the list still shows if it fails.
    let usage = admin_call(s, Method::Post, "/dashboard/users-usage", vec![], Some(serde_json::json!({ "user_ids": ids })))
        .await
        .unwrap_or_default();
    merge_user_costs(&mut list, &usage);
    Ok(list)
}

/// Copies `today_actual_cost` / `total_actual_cost` from the users-usage
/// response (`{ stats: { "<id>": {...} } }`) onto each listed user.
pub fn merge_user_costs(list: &mut serde_json::Value, usage: &serde_json::Value) {
    let Some(items) = list.get_mut("items").and_then(|v| v.as_array_mut()) else { return };
    for u in items {
        let id = u.get("id").and_then(|v| v.as_i64()).unwrap_or_default();
        let st = usage.get("stats").and_then(|m| m.get(id.to_string()));
        let get = |k: &str| st.and_then(|x| x.get(k)).and_then(|v| v.as_f64()).unwrap_or(0.0);
        if let Some(o) = u.as_object_mut() {
            o.insert("today_cost".into(), get("today_actual_cost").into());
            o.insert("month_cost".into(), get("total_actual_cost").into());
        }
    }
}

#[tauri::command]
pub async fn admin_user(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, &format!("/users/{id}"), vec![], None).await
}

#[tauri::command]
pub async fn admin_usage(s: State<'_, Session>, query: Query) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/usage", query, None).await
}

#[tauri::command]
pub async fn admin_user_concurrency(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/ops/user-concurrency", vec![], None).await
}

/// One user's requests in flight, split by the group of the API key they came through.
#[tauri::command]
pub async fn admin_user_groups(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, &format!("/users/{id}/group-concurrency"), vec![], None).await
}

#[tauri::command]
pub async fn admin_user_inviter(s: State<'_, Session>, id: i64) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, &format!("/users/{id}/inviter"), vec![], None).await
}

/// Lets a user create invite links, or stops it and expires their unused links.
#[tauri::command]
pub async fn admin_user_set_inviter(s: State<'_, Session>, id: i64, allowed: bool) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let body = serde_json::json!({ "allowed": allowed });
    admin_call(s, Method::Put, &format!("/users/{id}/inviter"), vec![], Some(body)).await
}

/// Adds to or takes from a user's balance; `amount` must be above 0.
#[tauri::command]
pub async fn admin_user_balance(s: State<'_, Session>, id: i64, amount: f64, add: bool, notes: String) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    if !(amount > 0.0 && amount.is_finite()) {
        return Err(Error::Other(tr("金额需要大于 0", "The amount must be above 0").into()));
    }
    let body = serde_json::json!({ "balance": amount, "operation": if add { "add" } else { "subtract" }, "notes": notes.trim() });
    admin_call(s, Method::Post, &format!("/users/{id}/balance"), vec![], Some(body)).await
}

#[tauri::command]
pub async fn admin_user_status(s: State<'_, Session>, id: i64, active: bool) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let body = serde_json::json!({ "status": if active { "active" } else { "disabled" } });
    admin_call(s, Method::Put, &format!("/users/{id}"), vec![], Some(body)).await
}

#[tauri::command]
pub async fn admin_lottery_settings(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/lottery/settings", vec![], None).await
}

#[tauri::command]
pub async fn admin_lottery_save(s: State<'_, Session>, settings: serde_json::Value) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Put, "/lottery/settings", vec![], Some(settings)).await
}

/// Active groups, for picking the group a token-pack prize pays for.
#[tauri::command]
pub async fn admin_groups(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/groups/all", vec![], None).await
}

/// The recommended settings, for the form only; nothing is saved.
#[tauri::command]
pub async fn admin_lottery_defaults(s: State<'_, Session>) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/lottery/settings/defaults", vec![], None).await
}

/// One day's totals and big wins; `date` is `YYYY-MM-DD`, empty for today.
#[tauri::command]
pub async fn admin_lottery_summary(s: State<'_, Session>, date: String) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    admin_call(s, Method::Get, "/lottery/summary", q(&[("date", &date)]), None).await
}

/// Draw records. Empty filters are left out; `rarity` may be a comma list.
#[tauri::command]
pub async fn admin_lottery_draws(
    s: State<'_, Session>,
    date: String,
    rarity: String,
    user_id: Option<i64>,
    page: u32,
    page_size: u32,
) -> Result<serde_json::Value> {
    let s = &*s.current().await;
    let user = user_id.map(|u| u.to_string()).unwrap_or_default();
    let (page, size) = (page.max(1).to_string(), page_size.clamp(1, 200).to_string());
    let query = q(&[("date", &date), ("rarity", &rarity), ("user_id", &user), ("page", &page), ("page_size", &size)]);
    admin_call(s, Method::Get, "/lottery/draws", query, None).await
}

#[tauri::command]
pub async fn install_tool(s: State<'_, Session>, tool: ToolId) -> Result<InstallStarted> {
    let network = s.current().await.client.network.clone();
    install::install(tool, &tools::home_dir(), &network).await
}

#[tauri::command]
pub async fn relay_origin(s: State<'_, Session>) -> Result<String> {
    Ok(s.current().await.client.origin().to_string())
}

/// The UI's language, for messages produced here.
#[tauri::command]
pub fn set_language(code: String) {
    crate::lang::set(&code);
}

// ---- New task (agent) ----

use agent::catalog::AgentModels;
#[cfg(test)]
use agent::catalog::agent_model_list;

#[tauri::command]
pub fn agent_harnesses() -> Vec<agent::HarnessInfo> {
    agent::harnesses()
}

#[tauri::command]
pub fn agent_list_custom_keys(s: State<'_, Session>) -> Result<Vec<agent::CustomApiKeyProfile>> {
    Ok(custom_key_records(&s)?.into_iter().map(|(profile, _)| profile).collect())
}

#[tauri::command]
pub async fn agent_save_custom_key(s: State<'_, Session>, input: agent::SaveCustomApiKeyInput) -> Result<agent::CustomApiKeyProfile> {
    let base = reqwest::Url::parse(&input.base_url).map_err(|_| Error::Config("base_url must be http:// or https://".into()))?;
    if !matches!(base.scheme(), "http" | "https") { return Err(Error::Config("base_url must be http:// or https://".into())); }
    let mut records = custom_key_records(&s)?;
    let now = chrono::Utc::now().timestamp();
    let id = input.id.filter(|id| !id.trim().is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let existing = records.iter().position(|(p, _)| p.id == id);
    let secret = input.api_key.clone().or_else(|| existing.and_then(|i| Some(records[i].1.clone()))).unwrap_or_default();
    let mut models = input.models;
    if models.is_empty() && !secret.is_empty() { models = probe_custom_models(&s, &input.base_url, input.wire, &secret).await; }
    if models.is_empty() { models = preset_models(&input.provider); }
    let profile = agent::CustomApiKeyProfile { id: id.clone(), name: input.name, provider: input.provider, base_url: input.base_url, wire: input.wire, masked_key: custom_key_mask(&secret), models, created_at: existing.map(|i| records[i].0.created_at).unwrap_or(now), updated_at: now };
    if let Some(i) = existing { records[i] = (profile.clone(), secret); } else { records.push((profile.clone(), secret)); }
    s.device_store_set("agent.custom_keys.v1", &serde_json::to_string(&records).map_err(|e| Error::Other(e.to_string()))?)?;
    Ok(profile)
}

#[tauri::command]
pub fn agent_delete_custom_key(s: State<'_, Session>, id: String) -> Result<()> {
    let mut records = custom_key_records(&s)?;
    records.retain(|(p, _)| p.id != id);
    s.device_store_set("agent.custom_keys.v1", &serde_json::to_string(&records).map_err(|e| Error::Other(e.to_string()))?)
}

#[tauri::command]
pub async fn agent_models(s: State<'_, Session>, harness: Option<String>, credential: Option<agent::CredentialSelection>, refresh: Option<bool>) -> Result<AgentModels> {
    let device = &*s;
    let current = s.current().await;
    let s = &*current;
    let harness = harness.as_deref().unwrap_or("builtin");
    if credential.as_ref().is_some_and(|c| c.kind == "local") {
        if !agent::supports_local_account(harness) {
            return Err(Error::Config(format!("Harness {harness} does not support local accounts")));
        }
        return Ok(agent::catalog::local_catalog(harness).models);
    }
    if credential.as_ref().is_some_and(|c| c.kind == "api_key") {
        let id = credential.as_ref().and_then(|c| c.key_id.as_deref()).ok_or_else(|| Error::Config("Missing custom API key profile".into()))?;
        let mut records = custom_key_records(device)?;
        let index = records.iter().position(|(p, _)| p.id == id).ok_or_else(|| Error::Config("Custom API key profile not found".into()))?;
        let (profile, secret) = records[index].clone();
        let probed = refresh == Some(true) || profile.models.is_empty();
        let models = if probed { probe_custom_models(device, &profile.base_url, profile.wire, &secret).await } else { profile.models.clone() };
        let models = if models.is_empty() { preset_models(&profile.provider) } else { models };
        if probed && !models.is_empty() {
            records[index].0.models = models.clone();
            records[index].0.updated_at = chrono::Utc::now().timestamp();
            device.device_store_set("agent.custom_keys.v1", &serde_json::to_string(&records).map_err(|e| Error::Other(e.to_string()))?)?;
        }
        return Ok(agent::catalog::catalog_from_models(harness, models).models);
    }
    let uid = s.active_identified().await?;
    if refresh == Some(true) { agent::catalog::invalidate_entry(s.client.origin(), uid, harness); }
    let catalog = agent::catalog::load(s, uid, harness).await?;
    if s.active().await != Some(uid) { return Err(Error::Unauthorized); }
    Ok(catalog.models)
}

#[tauri::command]
pub async fn agent_sessions(s: State<'_, Session>) -> Result<Vec<agent::Summary>> {
    let s = &*s.current().await;
    if s.active().await.is_none() {
        return Ok(vec![]);
    }
    let owner = agent_owner(s).await?;
    Ok(agent::store::list(&agent::root(), &owner))
}

fn owner_for(s: &StationSession, account_id: i64) -> agent::store::Owner {
    agent::store::Owner {
        account_id,
        origin: s.client.origin().to_owned(),
    }
}

async fn agent_owner(s: &StationSession) -> Result<agent::store::Owner> {
    Ok(owner_for(s, s.active_identified().await?))
}

#[tauri::command]
pub async fn agent_session(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    id: String,
) -> Result<agent::StoredSession> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let mut session = agent::store::load_visible(&agent::root(), &id, &owner)?;
    if !agent::is_running(&runs, &owner, &id).await {
        agent::store::settle_interrupted(&mut session);
    }
    Ok(session)
}

/// Tasks matching a search, read off disk away from the UI thread.
#[tauri::command]
pub async fn agent_search(s: State<'_, Session>, query: String) -> Result<Vec<agent::store::Hit>> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let search_owner = owner.clone();
    let hits = tauri::async_runtime::spawn_blocking(move || agent::store::search(&agent::root(), &search_owner, &query, 50))
        .await
        .map_err(|e| Error::Other(e.to_string()))?;
    if s.active().await != Some(owner.account_id) {
        return Err(Error::Unauthorized);
    }
    Ok(hits)
}

/// Rename, pin or archive a task from the sidebar.
#[tauri::command]
pub async fn agent_update_session(s: State<'_, Session>, id: String, patch: agent::store::Patch) -> Result<agent::Summary> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    agent::store::update(&agent::root(), &id, &owner, patch)
}

#[tauri::command]
pub async fn agent_list_skills(workdir: Option<String>) -> Result<Vec<agent::skills::SkillInfo>> {
    let project = agent::memory::project(&agent::root(), workdir.as_deref())?;
    tokio::task::spawn_blocking(move || agent::skills::list(project.as_deref()))
        .await.map_err(|_| Error::Other("Skill scan failed".into()))
}

#[tauri::command]
pub async fn agent_memory_get(s: State<'_, Session>, workdir: Option<String>) -> Result<agent::memory::MemorySnapshot> {
    let owner = agent_owner(&*s.current().await).await?;
    let root = agent::root();
    let work = agent::memory::project(&root,workdir.as_deref())?;
    agent::memory::Memory::new(&root,&owner,work.as_deref(),"").snapshot()
}

#[tauri::command]
pub async fn agent_memory_save(s: State<'_, Session>, scope: String, workdir: Option<String>, content: String) -> Result<agent::memory::MemorySnapshot> {
    let owner = agent_owner(&*s.current().await).await?;
    let root = agent::root();
    let work = agent::memory::project(&root,workdir.as_deref())?;
    agent::memory::Memory::new(&root,&owner,work.as_deref(),"").save(&scope,&content)
}

#[tauri::command]
pub async fn agent_memory_settings_set(s: State<'_, Session>, dream_enabled: bool, workdir: Option<String>) -> Result<agent::memory::MemorySnapshot> {
    let owner = agent_owner(&*s.current().await).await?; let root=agent::root(); let work=agent::memory::project(&root,workdir.as_deref())?;
    agent::memory::Memory::new(&root,&owner,work.as_deref(),"").set_settings(agent::memory::MemorySettings{dream_enabled})
}
#[tauri::command]
pub async fn agent_memory_rollback(s: State<'_, Session>, revision_id: String, workdir: Option<String>) -> Result<agent::memory::MemorySnapshot> {
    let owner = agent_owner(&*s.current().await).await?; let root=agent::root(); let work=agent::memory::project(&root,workdir.as_deref())?;
    agent::memory::Memory::new(&root,&owner,work.as_deref(),"").rollback(&revision_id)
}
#[tauri::command]
pub async fn agent_memory_bootstrap_probe(s: State<'_, Session>, jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>, options: agent::memory_jobs::MemoryBootstrapProbeOptions, channel: Channel<agent::memory_jobs::MemoryJobEvent>) -> Result<agent::memory_jobs::MemoryBootstrapProbeResult> {
    let current = s.current().await; let owner=agent_owner(&current).await?; let (prep, model) = prepare_memory_job(&current, owner.clone(), options.model.clone()).await?;
    agent::memory_jobs::probe(&agent::root(),&owner,&prep,&model,options,&jobs,&channel).await
}
#[tauri::command]
pub async fn agent_memory_bootstrap_commit(s: State<'_, Session>, jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>, options: agent::memory_jobs::MemoryBootstrapCommitOptions, channel: Channel<agent::memory_jobs::MemoryJobEvent>) -> Result<agent::memory_jobs::MemoryJobResult> {
    let current = s.current().await; let owner=agent_owner(&current).await?; let (prep, model) = prepare_memory_job(&current, owner.clone(), options.model.clone()).await?;
    agent::memory_jobs::commit(&agent::root(),&owner,&prep,&model,options,&jobs,&channel).await
}
#[tauri::command]
pub async fn agent_memory_refresh(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    jobs: State<'_, agent::memory_jobs::SharedMemoryJobs>,
    options: agent::memory_jobs::MemoryRefreshOptions,
    channel: Channel<agent::memory_jobs::MemoryJobEvent>,
) -> Result<agent::memory_jobs::MemoryJobResult> {
    let current = s.current().await;
    let owner = agent_owner(&current).await?;
    let root = agent::root();
    if options.kind == "dream" {
        let work = agent::memory::project(&root, options.workdir.as_deref())?;
        let snapshot = agent::memory::Memory::new(&root, &owner, work.as_deref(), "").snapshot()?;
        if runs.has_active() || !snapshot.dream_due {
            return Ok(agent::memory_jobs::MemoryJobResult {
                snapshot,
                changed_scopes: vec![],
                summary: if runs.has_active() { "Skipped while coding" } else { "Dream is not due" }.into(),
                revision_id: None,
                no_changes: true,
            });
        }
    }
    let (prep, model) = prepare_memory_job(&current, owner.clone(), options.model.clone()).await?;
    agent::memory_jobs::refresh(&root, &owner, &prep, &model, options, &jobs, runs.has_active(), &channel).await
}

#[derive(Debug, serde::Serialize)]
pub struct CompactSessionResult {
    pub summary: String,
    pub compacted_turns: usize,
    pub session: agent::StoredSession,
}

#[tauri::command]
pub async fn agent_compact_session(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    session: String,
) -> Result<CompactSessionResult> {
    let current = s.current().await;
    let owner = agent_owner(&current).await?;
    let stored = agent::store::for_turn(&agent::root(), &session, &owner)?
        .ok_or_else(|| Error::Other(crate::lang::tr("找不到这个任务", "Task not found").into()))?;
    let mut options = agent::SendOptions {
        session: session.clone(),
        prompt: String::new(),
        images: vec![],
        attachments: vec![],
        model: stored.model.clone().unwrap_or_default(),
        harness: Some("builtin".into()),
        workdir: stored.workdir.clone(),
        use_worktree: None,
        effort: "low".into(),
        lang: "en".into(),
        clarify: Some(false),
        permission_mode: Some("workspace".into()), credential: None,
    };
    let prep = prepare_agent_turn(Some(&*s), &current, owner.clone(), &agent::root(), &mut options).await?;
    let (summary, compacted_turns, session) = agent::compact_session(&agent::root(), &runs, &owner, &session, &prep, Some(&options.model)).await?;
    Ok(CompactSessionResult { summary, compacted_turns, session })
}

#[tauri::command]
pub async fn agent_set_workdir(
    s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, session: String, workdir: String,
) -> Result<agent::Summary> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let _change = runs.try_begin_workdir_change(&owner, &session)?;
    let dir = crate::workbench::directory(&workdir)?;
    agent::store::set_workdir(&agent::root(), &session, &owner, dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn agent_truncate_turns(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, session: String, keep_turns: usize) -> Result<agent::StoredSession> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let _change = runs.try_begin_workdir_change(&owner, &session)?;
    agent::store::truncate_turns(&agent::root(), &session, &owner, keep_turns)
}

#[tauri::command]
pub async fn agent_fork_session(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, session: String, through_turn: usize, title: Option<String>) -> Result<agent::StoredSession> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let _change = runs.try_begin_workdir_change(&owner, &session)?;
    agent::store::fork_session(&agent::root(), &session, &owner, through_turn, title)
}

#[derive(Debug, serde::Serialize)]
pub struct WorktreeMergeResult { pub target_branch: Option<String>, pub merged_branch: String, pub removed: bool, pub summary: agent::Summary }

#[tauri::command]
pub async fn agent_merge_worktree(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, session: String, delete_after: Option<bool>) -> Result<WorktreeMergeResult> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let _change = runs.try_begin_workdir_change(&owner, &session)?;
    let stored = agent::store::for_turn(&agent::root(), &session, &owner)?.ok_or_else(|| Error::Other("Task not found".into()))?;
    let (worktree, base, branch) = (stored.workdir.clone().ok_or_else(|| Error::Other("Missing worktree".into()))?, stored.base_workdir.clone().ok_or_else(|| Error::Other("Missing base workdir".into()))?, stored.worktree_branch.clone().ok_or_else(|| Error::Other("Missing worktree branch".into()))?);
    let (target_branch, removed) = workbench::merge_managed_worktree(&worktree, &base, &branch, delete_after.unwrap_or(false)).await?;
    let summary = if removed {
        agent::store::detach_worktree(&agent::root(), &session, &owner, base)?
    } else {
        agent::store::for_turn(&agent::root(), &session, &owner)?.map(|s| agent::store::summary(&agent::root(), &s)).ok_or_else(|| Error::Other("Task not found".into()))?
    };
    Ok(WorktreeMergeResult { target_branch, merged_branch: branch, removed, summary })
}

#[tauri::command]
pub async fn agent_remove_worktree(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, session: String) -> Result<agent::Summary> {
    let s = &*s.current().await;
    let owner = agent_owner(s).await?;
    let _change = runs.try_begin_workdir_change(&owner, &session)?;
    let stored = agent::store::for_turn(&agent::root(), &session, &owner)?.ok_or_else(|| Error::Other("Task not found".into()))?;
    let path = stored.workdir.clone().ok_or_else(|| Error::Other("Missing worktree".into()))?;
    let branch = stored.worktree_branch.clone().ok_or_else(|| Error::Other("Missing worktree branch".into()))?;
    workbench::remove_managed(&path, &branch).await?;
    agent::store::detach_worktree(&agent::root(), &session, &owner, stored.base_workdir.clone().unwrap_or(path))
}

#[tauri::command]
pub async fn agent_delete_session(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, id: String) -> Result<()> {
    let s = &*s.current().await;
    agent::delete(&runs, agent_owner(s).await?, id).await
}

async fn prepare_agent_turn(
    device: Option<&Session>,
    s: &std::sync::Arc<StationSession>,
    owner: agent::store::Owner,
    root: &std::path::Path,
    options: &mut agent::SendOptions,
) -> Result<agent::Prepared> {
    let user_id = owner.account_id;
    let saved = agent::store::for_turn(root, &options.session, &owner)?;
    let previous = saved.as_ref().and_then(agent::StoredSession::saved_harness);
    let harness = options.harness.as_deref().or(previous).unwrap_or("builtin").to_owned();
    if options.model.is_empty() && previous == Some(&harness) {
        options.model = saved.as_ref().and_then(|s| s.model.clone()).unwrap_or_default();
    }
    let selection = options.credential.clone().or_else(|| saved.as_ref().and_then(|s| s.credential_kind.clone().map(|kind| agent::CredentialSelection { kind, key_id: s.credential_key_id.clone() }))).unwrap_or_default();
    if selection.kind == "local" && !agent::supports_local_account(&harness) {
        return Err(Error::Config(format!("Harness {harness} does not support local accounts")));
    }
    options.credential = Some(selection.clone());
    let (key, vendor, wire_override, inference_origin) = if selection.kind == "local" {
        let model = if options.model.trim().is_empty() { agent::catalog::local_catalog(&harness).models.default.unwrap_or_else(|| "auto".into()) } else { options.model.clone() };
        options.model = model.clone();
        (String::new(), tools::vendor(&model).to_owned(), None, s.client.origin().to_owned())
    } else if selection.kind == "api_key" {
        let id = selection.key_id.clone().ok_or_else(|| Error::Config("Missing custom API key profile".into()))?;
        let device = device.ok_or_else(|| Error::Config("Custom API key profile unavailable".into()))?;
        let (profile, secret) = custom_key_records(device)?.into_iter().find(|(p, _)| p.id == id).ok_or_else(|| Error::Config("Custom API key profile not found".into()))?;
        let model = if options.model.trim().is_empty() { profile.models.first().cloned().unwrap_or_else(|| "default".into()) } else { options.model.clone() };
        options.model = model.clone();
        let inferred = tools::vendor(&model);
        (secret, if inferred.is_empty() { profile.provider } else { inferred.to_owned() }, Some(profile.wire), profile.base_url)
    } else {
        let catalog = agent::catalog::load(s, user_id, &harness).await?;
        let (key, selected) = catalog.select(s, user_id, &options.model).await?;
        options.model = selected.id;
        (key, selected.vendor, None, s.client.origin().to_owned())
    };
    options.harness = Some(harness.clone());
    let agent_pat = if harness == "codex" && selection.kind == "cloudborne" { s.ensure_agent_pat(user_id).await? } else { None };
    if s.active().await != Some(user_id) {
        return Err(Error::Unauthorized);
    }
    Ok(agent::Prepared {
        network: s.client.network.clone(),
        api_key: key,
        owner,
        agent_pat,
        http: s.client.no_redirect_http(),
        vendor,
        gateway_session: Some(s.clone()),
        inference_origin,
        wire_override,
        credential: selection,
    })
}

async fn prepare_memory_job(s: &std::sync::Arc<StationSession>, owner: agent::store::Owner, requested: Option<String>) -> Result<(agent::Prepared, String)> {
    let uid = owner.account_id;
    let catalog = agent::catalog::load(s, uid, "builtin").await?;
    let selected_result = if let Some(value) = requested.as_deref().filter(|value| !value.trim().is_empty()) {
        catalog.select(s, uid, value).await
    } else {
        catalog.select(s, uid, "").await
    };
    let (token, selected) = match selected_result {
        Ok(value) => value,
        Err(_) => catalog.select(s, uid, "").await?,
    };
    if s.active().await != Some(uid) {
        return Err(Error::Unauthorized);
    }
    Ok((agent::Prepared { network: s.client.network.clone(), http: s.client.no_redirect_http(), vendor: selected.vendor, api_key: token, owner, agent_pat: None, gateway_session: Some(s.clone()), inference_origin: s.client.origin().to_owned(), wire_override: None, credential: agent::CredentialSelection::default() }, selected.id))
}

#[tauri::command]
pub async fn agent_send(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    webview: tauri::Webview,
    opts: Option<agent::SendOptions>,
    on_event: Option<tauri::ipc::JavaScriptChannelId>,
    options: Option<agent::SendOptions>,
    channel: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<String> {
    let device_store = &*s;
    let session = s.current().await;
    let s = &*session;
    // Accept both the current opts/onEvent and the original options/channel IPC.
    let mut options = opts.or(options).ok_or_else(|| Error::Other("Missing opts".into()))?;
    let channel: Channel<agent::Event> = on_event.or(channel).ok_or_else(|| Error::Other("Missing onEvent".into()))?.channel_on(webview);
    let id = options.session.clone();
    let owner = agent_owner(s).await?;
    let mut registered = agent::reserve(runs.inner().clone(), &owner, &id)?;
    let root = agent::root();
    let prepare = prepare_agent_turn(Some(device_store), &session, owner, &root, &mut options);
    let prepared = tokio::select! {
        biased;
        _ = &mut registered.stop => {
            drop(registered);
            let _ = channel.send(agent::Event::Stopped);
            return Ok(id);
        }
        result = prepare => result,
    };
    let prep = match prepared {
        Ok(prep) => prep,
        Err(e @ Error::Coded { .. }) => return Err(e),
        Err(e) => {
            let kind = if matches!(e, Error::Unauthorized) { "auth" } else { agent::classify(&e.to_string()) };
            let _ = channel.send(agent::Event::Failed { kind, message: agent::scrub_failure(e.to_string(), "") });
            return Ok(id);
        }
    };
    tauri::async_runtime::spawn(async move {
        let ch = channel.clone();
        let key = prep.api_key.clone();
        if let Err(e) = agent::run_turn(registered, options, prep, channel).await {
            let _ = ch.send(agent::Event::Failed { kind: "other", message: agent::scrub_failure(e.to_string(), &key) });
        }
    });
    Ok(id)
}

#[tauri::command]
pub async fn agent_steer(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    options: agent::SteerOptions,
) -> Result<agent::SteerResult> {
    let s = &*s.current().await;
    agent::steer(&runs, agent_owner(s).await?, options)
}

#[tauri::command]
pub async fn agent_cancel_steer(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    session: String,
    steer_id: String,
) -> Result<bool> {
    let s = &*s.current().await;
    Ok(agent::cancel_steer(&runs, agent_owner(s).await?, session, &steer_id))
}

#[tauri::command]
pub async fn agent_stop(s: State<'_, Session>, runs: State<'_, agent::SharedRuns>, id: String) -> Result<()> {
    let s = &*s.current().await;
    agent::stop(&runs, agent_owner(s).await?, id).await;
    Ok(())
}

/// The user's answer to a question the agent asked mid-turn.
#[tauri::command]
pub async fn agent_answer(
    s: State<'_, Session>,
    runs: State<'_, agent::SharedRuns>,
    session: String,
    request: String,
    answers: std::collections::BTreeMap<String, Vec<String>>,
) -> Result<()> {
    let s = &*s.current().await;
    agent::answer(&runs, agent_owner(s).await?, session, request, answers).await
}

#[cfg(test)]
mod auth_tests {
    use super::*;
    use crate::api::test_relay::{ok, serve};
    use serde_json::json;

    #[tokio::test]
    async fn agent_send_prepares_every_harness_without_key_or_group_requests() {
        use crate::session::tests::{gateway, session, sign_in};
        for (harness, model) in [
            ("builtin", "deepseek-chat"),
            ("codex", "gpt-5.4"),
            ("claude", "claude-sonnet-4-6"),
            ("antigravity", "gemini-helium"),
            ("pi", "deepseek-chat"),
            ("dsh", "deepseek-chat"),
        ] {
            let mut replies = vec![
                gateway("cb_dt_turn"),
                ("200 OK", json!({"data":[{"id":model}]}).to_string()),
            ];
            if harness == "codex" {
                replies.push(("404 Not Found", "{}".into()));
            }
            let (origin, seen) = serve(replies).await;
            let tmp = tempfile::tempdir().unwrap();
            let s = std::sync::Arc::new(session(tmp.path(), &origin));
            sign_in(&s, 51).await;
            let mut options = serde_json::from_value(json!({
                "session": uuid::Uuid::new_v4().to_string(), "prompt": "test", "harness": harness
            })).unwrap();
            let prep = prepare_agent_turn(None, &s, agent_owner(&s).await.unwrap(), tmp.path(), &mut options).await.unwrap();
            assert_eq!(prep.api_key, "cb_dt_turn");
            assert_eq!(options.model, model);
            let requests = seen.await.unwrap();
            assert!(requests[0].starts_with("POST /api/v1/desktop/gateway-token "));
            let path = if harness == "antigravity" { "GET /v1beta/models " } else { "GET /v1/models " };
            assert!(requests[1].starts_with(path));
            assert!(requests.len() >= 2);
            if harness == "codex" {
                assert!(requests.iter().any(|r| r.starts_with("GET /api/v1/user/agent-tokens?")) || requests.iter().all(|r| !r.starts_with("POST /api/v1/keys ")));
            }
            assert!(!requests.iter().any(|r| r.starts_with("POST /api/v1/keys ")));
        }
    }

    #[tokio::test]
    async fn connect_existing_key_probes_after_install_and_undoes_rejection() {
        use crate::session::tests::{session, sign_in};
        for rejected in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().to_owned();
            let cfg = tools::codex::config_path(&home);
            let auth = tools::codex::auth_path(&home);
            let original = "model = \"user\"\n";
            crate::fsx::write_atomic(&cfg,original).unwrap();
            let models = ("200 OK",json!({"data":[{"id":"gpt-5.4"},{"id":"deepseek-v4"}]}).to_string());
            let mut count = 0;
            let check = auth.clone();
            let (origin, seen) = crate::api::test_relay::serve_with(vec![
                ok(json!({"items":[{"id":6,"name":"omni","key":"dummy","status":"active","is_omni":true}]})),
                models.clone(), if rejected {("401 Unauthorized","{}".into())} else { models },
            ], move |_| {
                count += 1;
                assert_eq!(check.exists(),count==3);
            }).await;
            let s = session(&home,&origin);
            sign_in(&s,3).await;
            let result=connect_at(&s,&home,ToolId::Codex,None,Some(6),ConnectScope::All).await;
            if rejected {
                assert!(result.err().unwrap().to_string().contains("401"));
                assert!(!auth.exists());
                assert_eq!(crate::fsx::read_or_empty(&cfg).unwrap(),original);
                assert!(!tools::is_connected(ToolId::Codex,&home).unwrap());
            } else {
                let result=result.unwrap();
                assert!(result.verified);
                assert_eq!(result.models,1);
                assert_eq!(result.connected_surfaces,["cli","desktop"]);
                let st=state::load(&home).unwrap();
                assert_eq!(st.tool_keys.len(),2);
                assert!(st.tool_keys.values().all(|key|!key.managed));
            }
            let requests=seen.await.unwrap();
            assert_eq!(requests.len(),3);
            assert!(requests.iter().all(|req|req.starts_with("GET ")));
        }
    }

    #[tokio::test]
    async fn desktop_update_tracks_legacy_cli_and_only_last_disconnect_deletes_key() {
        use crate::session::tests::{session, sign_in};
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let tool = ToolId::Codex;
        let old = crate::fsx::append_block("model_provider = 'cloudborne'\n",
            "[model_providers.cloudborne]\nwire_api = 'responses'\nbase_url = 'https://relay.example/v1'\nexperimental_bearer_token = 'dummy'").unwrap();
        crate::fsx::write_atomic(&tools::codex::config_path(home), &old).unwrap();
        let models = ("200 OK", json!({"data":[{"id":"gpt-5.4"}]}).to_string());
        let (origin, seen) = serve(vec![
            ok(json!({"items":[{"id":6,"name":key_name(tool),"group_id":4,"key":"dummy","status":"active"}]})),
            models.clone(), models.clone(), ok(json!({"token":"cb_dt_test","expires_at":"2099-01-01T00:00:00Z","expires_in":7200})),
            models, ok(json!({})), ("200 OK", json!({"data":[{"id":"gpt-6.2-sol"}]}).to_string()),
        ]).await;
        let s = session(home, &origin);
        sign_in(&s, 3).await;
        assert_eq!(tools::surfaces(tool, home).unwrap(), (true, false));
        connect_at(&s, home, tool, Some(4), None, ConnectScope::Desktop).await.unwrap();
        let mut st = state::load(home).unwrap();
        assert_eq!(st.tool_keys["Codex.cli"], st.tool_keys["Codex.desktop"]);
        assert!(st.tool_keys["Codex.cli"].managed);
        // Reproduce an older desktop-only tracking record.
        st.tool_keys.remove("Codex.cli");
        state::save(home, &st).unwrap();
        let load = || agent::catalog::load(&s, 3, "builtin");
        assert_eq!(load().await.unwrap().models.models, ["gpt-5.4"]);
        let result = disconnect_at(&s, home, tool, true, ConnectScope::Desktop).await.unwrap();
        assert!(!result.key_deleted);
        assert_eq!(load().await.unwrap().models.models, ["gpt-5.4"]);
        assert_eq!(tools::surfaces(tool, home).unwrap(), (true, false));
        assert_eq!(state::load(home).unwrap().tool_keys["Codex.cli"].id, 6);
        let result = disconnect_at(&s, home, tool, true, ConnectScope::Cli).await.unwrap();
        assert!(result.key_deleted);
        assert_eq!(serde_json::to_value(&result).unwrap(), json!({"backups":result.backups,"key_deleted":true}));
        assert!(state::load(home).unwrap().tool_keys.is_empty());
        assert_eq!(load().await.unwrap().models.models, ["gpt-6.2-sol"]);
        assert!(seen.await.unwrap()[5].starts_with("DELETE /api/v1/keys/6 "));
    }

    #[tokio::test]
    async fn disconnect_skips_unmanaged_unrequested_foreign_and_referenced_keys() {
        use crate::session::tests::{session, sign_in};
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let (origin, _) = serve(vec![]).await;
        let s = session(home, &origin);
        sign_in(&s, 3).await;
        for reason in ["manual", "disabled", "account", "station", "referenced"] {
            let mut st = state::State::default();
            let key = ToolKey {
                origin: if reason == "station" { "https://other.example".into() } else { origin.clone() },
                user_id: if reason == "account" { 4 } else { 3 },
                id: 10, managed: reason != "manual",
            };
            st.tool_keys.insert("Codex.cli".into(), key.clone());
            if reason == "referenced" { st.tool_keys.insert("Pi.cli".into(), key); }
            state::save(home, &st).unwrap();
            let result = disconnect_at(&s, home, ToolId::Codex, reason != "disabled", ConnectScope::Cli).await.unwrap();
            assert_eq!(result, DisconnectResult { backups: vec![], key_deleted: false });
        }
    }

    #[tokio::test]
    async fn rejected_codex_key_rotation_preserves_both_surfaces_and_original_restore_data() {
        use crate::session::tests::{session, sign_in};
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let mut initial = tools::test_conn();
        initial.models = vec!["gpt-5.4".into()];
        tools::connect(ToolId::Codex,home,&initial).unwrap();
        let cfg = tools::codex::config_path(home);
        let auth = tools::codex::auth_path(home);
        let before = || [std::fs::read(&cfg).unwrap(), std::fs::read(&auth).unwrap(), std::fs::read(state::path(home)).unwrap()];
        let saved = before();
        let (origin,seen) = serve(vec![
            ok(json!({"items":[{"id":7,"name":"new","key":"dummy-new","status":"active"}]})),
            ("200 OK",json!({"data":[{"id":"gpt-6.3-astra"}]}).to_string()),
            ("403 Forbidden","{}".into()),
        ]).await;
        let s = session(home,&origin);
        sign_in(&s,3).await;
        let err = connect_at(&s,home,ToolId::Codex,None,Some(7),ConnectScope::Cli).await.err().unwrap();
        assert!(err.to_string().contains("403"));
        assert_eq!(seen.await.unwrap().len(),3);
        assert!(before() == saved);
        assert_eq!(tools::surfaces(ToolId::Codex,home).unwrap(),(true,true));
        tools::disconnect(ToolId::Codex,home).unwrap();
        assert!(!auth.exists());
    }

    #[tokio::test]
    async fn auth_capabilities_distinguish_disabled_passkeys_from_probe_failure() {
        let (origin, seen) = serve(vec![
            ok(json!({"passkey_enabled": true})),
            ok(json!({"passkey_enabled": false})),
            ("503 Service Unavailable", String::new()),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = crate::session::tests::session(dir.path(), &origin);
        for (reachable, passkey_enabled) in [(true, true), (true, false), (false, false)] {
            let capabilities = AuthCapabilities::probe(&s).await;
            assert_eq!(serde_json::to_value(capabilities).unwrap(), json!({
                "origin": origin,
                "reachable": reachable,
                "region_blocked": false,
                "station": {"id":"custom", "origin":origin, "can_switch":false},
                "passkey_enabled": passkey_enabled,
            }));
        }
        assert_eq!(seen.await.unwrap().len(), 3);
        let capabilities = AuthCapabilities::probe(&s).await;
        assert!(!capabilities.reachable);
        assert!(!capabilities.passkey_enabled);
    }

    #[tokio::test]
    async fn settings_are_flat_and_distinguish_region_blocks_bans_and_outages() {
        let flags = json!({
            "passkey_enabled":true, "totp_enabled":true, "registration_enabled":true, "promo_code_enabled":true,
            "payment_enabled":true, "payment_balance_disabled":true, "primary_site_url":"https://primary.example",
            "balance_synced_from_primary":true, "password_managed_by_primary":true,
            "channel_monitor_enabled":true, "channel_monitor_mode":"v2", "channel_monitor_default_interval_seconds":60,
            "model_plaza_enabled":true, "model_plaza_require_auth":true,
            "balance_low_notify_enabled":true, "balance_low_notify_threshold":12.3,
            "allow_user_view_error_requests":true, "hide_ccs_import_button":true,
            "contact_info":"test", "doc_url":"docs", "icp_number":"123", "icp_url":"registration",
            "public_security_beian_number":"456", "public_security_beian_url":"public"
        });
        let (origin, seen) = serve(vec![
            ok(flags.clone()),
            ("403 Forbidden", "<html>restricted</html>".into()),
            ("403 Forbidden", json!({"reason":"IP_BLOCKED","code":403}).to_string()),
            ("403 Forbidden", "<p>ip_banned</p>".into()),
            ("403 Forbidden", json!({"code":403,"reason":"ip_banned"}).to_string()),
            ("503 Unavailable", String::new()),
        ]).await;
        let dir = tempfile::tempdir().unwrap();
        let s = crate::session::tests::session(dir.path(), &origin);
        let settings = serde_json::to_value(PublicSettingsResponse::probe(&s).await).unwrap();
        assert_eq!(settings["reachable"], true);
        assert_eq!(settings["station"]["origin"], origin);
        for (key, value) in flags.as_object().unwrap() {
            assert_eq!(&settings[key], value, "{key}");
        }
        assert!(AuthCapabilities::probe(&s).await.region_blocked);
        for blocked in [true, false, false, false] {
            let response = PublicSettingsResponse::probe(&s).await;
            assert!(!response.reachable);
            assert_eq!(response.region_blocked, blocked);
        }
        assert_eq!(seen.await.unwrap().len(), 6);
    }

    #[tokio::test]
    async fn fetch_groups_for_merges_own_rates_falls_back_on_404_and_propagates_503() {
        use crate::session::tests::{session, sign_in};

        let available = json!([
            {"id": 57, "name": "Pro", "platform": "openai", "status": "active", "rate_multiplier": 0.35},
            {"id": 79, "name": "Claude", "platform": "anthropic", "status": "active", "rate_multiplier": 2.85},
            {"id": 103, "name": "Lite", "platform": "deepseek", "status": "active", "rate_multiplier": 0.30}
        ]);

        let (origin, seen) = serve(vec![
            ok(available.clone()),
            ok(json!({"57": 0.30, "103": 0.20})),
            ok(available.clone()),
            ("404 Not Found", r#"{"code":404,"message":"not found"}"#.into()),
            ok(available),
            ("503 Service Unavailable", r#"{"code":503,"message":"unavailable"}"#.into()),
        ]).await;

        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path(), &origin);
        sign_in(&s, 37).await;

        let merged = fetch_groups_for(&s, ToolId::Codex).await.unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].group.id, 57);
        assert_eq!(merged[0].group.rate_multiplier, 0.30);

        let fallback = fetch_groups_for(&s, ToolId::Codex).await.unwrap();
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].group.rate_multiplier, 0.35);

        let err = fetch_groups_for(&s, ToolId::Codex).await.unwrap_err();
        assert!(matches!(err, Error::RelayUnavailable(503)));

        let requests = seen.await.unwrap();
        assert_eq!(requests.len(), 6);
        assert!(requests[0].starts_with("GET /api/v1/groups/available "));
        assert!(requests[1].starts_with("GET /api/v1/groups/rates "));
    }
}

#[cfg(test)]
mod agent_tests {
    use super::*;

    fn group(id: i64, platform: &str, rate: f64, status: &str) -> Group {
        Group { id, name: String::new(), platform: platform.into(), status: status.into(), rate_multiplier: rate, ..Group::default() }
    }

    #[test]
    fn select_groups_for_applies_own_rates_and_sorts_by_tool_platform() {
        let groups = vec![
            group(79, "anthropic", 2.85, "active"),
            group(57, "openai", 0.35, "active"),
            group(103, "deepseek", 0.30, "active"),
            group(115, "openai", 0.10, "disabled"),
            group(102, "openai", 0.70, "active"),
        ];
        let own = [(57, 0.30), (102, 0.0), (103, 0.20)].into_iter().collect();

        let codex = select_groups_for(groups.clone(), &own, ToolId::Codex);
        let codex_summary: Vec<_> = codex.iter().map(|c| (c.group.id, c.group.rate_multiplier)).collect();
        assert_eq!(codex_summary, vec![(57, 0.30), (102, 0.70)]);

        let key_list = apply_own_rates(groups, &own);
        let key_summary: Vec<_> = key_list.iter().map(|g| (g.id, g.rate_multiplier)).collect();
        assert_eq!(key_summary, vec![(79, 2.85), (57, 0.30), (103, 0.20), (102, 0.70)]);
    }

    #[test]
    fn best_rate_per_platform_prefers_the_accounts_own() {
        let groups = [
            group(1, "openai", 0.37, "active"),
            group(2, "openai", 0.7, "active"),
            group(3, "anthropic", 2.85, "active"),
            group(4, "anthropic", 1.2, "active"),
            group(5, "anthropic", 0.1, "disabled"),
        ];
        let own = [(2, 0.25)].into_iter().collect();
        let r = best_rates(&groups, &own);
        assert_eq!(
            r,
            [
                PlatformRate { platform: "openai".into(), rate: 0.25 },
                PlatformRate { platform: "anthropic".into(), rate: 1.2 },
            ]
        );
    }

    #[test]
    fn user_costs_are_merged_by_id() {
        let mut list = serde_json::json!({ "items": [{ "id": 3 }, { "id": 4 }], "total": 2 });
        let usage = serde_json::json!({ "stats": { "3": { "today_actual_cost": 1.5, "total_actual_cost": 20.25 } } });
        merge_user_costs(&mut list, &usage);
        assert_eq!(list["items"][0]["today_cost"], 1.5);
        assert_eq!(list["items"][0]["month_cost"], 20.25);
        assert_eq!(list["items"][1]["today_cost"], 0.0);
    }

    #[test]
    fn empty_query_values_are_dropped() {
        assert_eq!(q(&[("date", ""), ("page", "2")]), vec![("page".to_string(), "2".to_string())]);
    }

    #[test]
    fn flagship_models_precede_older_and_compact_variants() {
        let ids = ["gpt-6.3-mini", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.3-nano",
            "gpt-6.2", "gpt-6.3-astra", "gpt-5.6-sol"];
        let result = agent_model_list(ids.into_iter().map(String::from).collect());
        assert_eq!(&result.models[..2], ["gpt-6.3-astra", "gpt-6.2-sol"]);
        assert_eq!(result.default.as_deref(), Some("gpt-6.3-astra"));
        assert!(result.items.len() >= 2);
    }

    #[test]
    fn agent_models_newest_first_with_codex_variants() {
        let ids = ["gpt-5.4-mini", "gpt-5.5", "gpt-5.3-codex", "gpt-5.6-terra", "gpt-image-2", "gpt-5.4", "gpt-5.6-sol", "claude-x"];
        let m = agent_model_list(ids.iter().map(|s| s.to_string()).collect());
        assert!(m.models.contains(&"gpt-5.3-codex".to_string()));
        assert_eq!(&m.models[..2], ["gpt-5.6-sol", "gpt-5.6-terra"]);
        assert_eq!(m.default.as_deref(), Some("gpt-5.6-sol"));
    }
}

use crate::workbench::{self, GitStatusInfo, GitCommitResult, WorktreeCreated, WorkbenchFileEntry, WorkbenchFileContent, WorkbenchExecResult};

#[tauri::command]
pub async fn workbench_pick_folder() -> Result<Option<String>> {
    workbench::pick().await
}

#[tauri::command]
pub async fn workbench_git_status(workdir: String) -> Result<GitStatusInfo> {
    workbench::status(&workbench::directory(&workdir)?).await
}

#[tauri::command]
pub async fn workbench_git_stage(workdir: String, paths: Option<Vec<String>>) -> Result<GitStatusInfo> { workbench::git_stage(&workbench::directory(&workdir)?, paths.as_deref()).await }
#[tauri::command]
pub async fn workbench_git_unstage(workdir: String, paths: Option<Vec<String>>) -> Result<GitStatusInfo> { workbench::git_unstage(&workbench::directory(&workdir)?, paths.as_deref()).await }
#[tauri::command]
pub async fn workbench_git_discard(workdir: String, path: String) -> Result<GitStatusInfo> { workbench::git_discard(&workbench::directory(&workdir)?, &path).await }
#[tauri::command]
pub async fn workbench_git_commit(workdir: String, message: String, stage_all: Option<bool>) -> Result<GitCommitResult> { workbench::git_commit(&workbench::directory(&workdir)?, &message, stage_all.unwrap_or(false)).await }

#[tauri::command]
pub async fn workbench_create_worktree(workdir: String, label: Option<String>) -> Result<WorktreeCreated> {
    workbench::create(&workbench::directory(&workdir)?, label.as_deref()).await
}

#[tauri::command]
pub async fn workbench_remove_worktree(worktree_path: String) -> Result<()> {
    workbench::remove(&workbench::directory(&worktree_path)?).await
}

#[tauri::command]
pub async fn workbench_list_files(workdir: String, rel_path: Option<String>) -> Result<Vec<WorkbenchFileEntry>> {
    workbench::list(&workbench::directory(&workdir)?, rel_path.as_deref().unwrap_or(""))
}

#[tauri::command]
pub async fn workbench_read_file(workdir: String, rel_path: String) -> Result<WorkbenchFileContent> {
    workbench::read(&workbench::directory(&workdir)?, &rel_path)
}

#[tauri::command]
pub async fn workbench_write_file(workdir: String, rel_path: String, content: String) -> Result<()> {
    workbench::write(&workbench::directory(&workdir)?, &rel_path, &content)
}

#[tauri::command]
pub async fn workbench_exec(workdir: String, command: String) -> Result<WorkbenchExecResult> {
    workbench::exec(&workbench::directory(&workdir)?, &command).await
}

#[tauri::command]
pub async fn workbench_exec_streaming(
    workdir: String, command: String, timeout_secs: Option<u64>, cwd: Option<String>,
) -> Result<WorkbenchExecResult> {
    workbench::exec_streaming(&workbench::directory(&workdir)?, &command, timeout_secs, cwd.as_deref(), |_| {}).await
}

#[tauri::command]
pub async fn workbench_search_files(workdir: String, query: String, limit: Option<usize>) -> Result<Vec<String>> {
    let root = workbench::directory(&workdir)?;
    let query = query.trim().to_owned();
    tauri::async_runtime::spawn_blocking(move || workbench::search_files(&root, &query, limit.unwrap_or(20).clamp(1, 50)))
        .await.map_err(|e| Error::Other(e.to_string()))?
}
