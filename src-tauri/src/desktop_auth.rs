//! RFC 8252 system-browser sign-in with a one-use IPv4 loopback listener.

use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Url;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinSet;
use tokio::time::timeout;
use uuid::Uuid;

use crate::api::{desktop_auth_error, User};
use crate::error::{Error, Result};
use crate::session::StationSession;

const CALLBACK_PATH: &str = "/callback";
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(180);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_HEADER_BYTES: usize = 8 * 1024;
const MAX_CONNECTIONS: usize = 8;

type Message = (&'static str, &'static str);
const CANCELLED: Message = ("已取消 Passkey 登录", "Passkey sign-in cancelled");
const TIMED_OUT: Message = (
    "等待浏览器验证超时，请重试",
    "Browser verification timed out. Please try again.",
);
const INVALID_CALLBACK: Message = (
    "桌面端授权参数无效，请重试",
    "Invalid desktop authorization request. Please try again.",
);
const BROWSER_ERROR: Message = (
    "浏览器验证失败，请重试",
    "Browser verification failed. Please try again.",
);
const VERIFIED: Message = ("浏览器验证已完成", "Browser verification complete");
const RETURN_TO_APP: Message = (
    "你可以关闭此标签页并返回 Cloudborne。",
    "You can close this tab and return to Cloudborne.",
);

#[derive(Clone, Copy)]
struct Language {
    english: bool,
}

impl Language {
    fn new(lang: Option<&str>) -> Self {
        Self {
            english: lang.map_or_else(crate::lang::english, |code| !code.starts_with("zh")),
        }
    }

    fn primary(self, (zh, en): Message) -> &'static str {
        if self.english {
            en
        } else {
            zh
        }
    }

    fn error(self, message: Message) -> Error {
        Error::Api(self.primary(message).into())
    }
}

#[derive(Default)]
pub struct SharedDesktopAuth {
    attempts: Mutex<Attempts>,
}

#[derive(Default)]
struct Attempts {
    last_id: u64,
    active: Option<ActiveAttempt>,
}

struct ActiveAttempt {
    attempt_id: u64,
    // Dropping this sender signals cancellation to the attempt.
    _cancellation: watch::Sender<()>,
}

pub(crate) struct Attempt<'a> {
    auth: &'a SharedDesktopAuth,
    attempt_id: u64,
    cancellation: watch::Receiver<()>,
    language: Language,
}

impl Attempt<'_> {
    pub(crate) async fn cancelled(&mut self) -> Error {
        let _ = self.cancellation.changed().await;
        self.language.error(CANCELLED)
    }

    pub(crate) fn commit(&self, commit: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut attempts = self.auth.attempts.lock().unwrap();
        if !attempts
            .active
            .as_ref()
            .is_some_and(|active| active.attempt_id == self.attempt_id)
        {
            return Err(self.language.error(CANCELLED));
        }
        // Hold the same lock as cancel/replacement through the synchronous session writes.
        let result = commit();
        attempts.active.take();
        result
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        let mut attempts = self.auth.attempts.lock().unwrap();
        // A replaced attempt may finish unwinding after its successor starts.
        if attempts
            .active
            .as_ref()
            .is_some_and(|active| active.attempt_id == self.attempt_id)
        {
            attempts.active.take();
        }
    }
}

impl SharedDesktopAuth {
    pub(crate) fn begin(&self, lang: Option<&str>) -> Attempt<'_> {
        let language = Language::new(lang);
        let (sender, cancellation) = watch::channel(());
        let mut attempts = self.attempts.lock().unwrap();
        let attempt_id = attempts
            .last_id
            .checked_add(1)
            .expect("Passkey attempt ID overflow");
        attempts.last_id = attempt_id;
        // Closing the previous channel wakes its select and drops its sockets.
        attempts.active = Some(ActiveAttempt {
            attempt_id,
            _cancellation: sender,
        });
        Attempt {
            auth: self,
            attempt_id,
            cancellation,
            language,
        }
    }

    pub fn cancel(&self) {
        self.attempts.lock().unwrap().active.take();
    }
}

impl Attempt<'_> {
    pub async fn sign_in(
        self,
        session: &StationSession,
        open_browser: impl FnOnce(Url) -> Result<()>,
    ) -> Result<User> {
        let client = &session.client;
        let mut attempt = self;
        let language = attempt.language;
        let (code, verifier, redirect_uri) = tokio::select! {
            biased;
            error = attempt.cancelled() => return Err(error),
            result = async {
                let callback = Loopback::bind().await?;
                let state = random_url_token();
                let verifier = random_url_token();
                let url = browser_url(client.origin(), &callback.redirect_uri, &state, &pkce_challenge(&verifier), language)?;
                open_browser(url)?;

                let redirect_uri = callback.redirect_uri.clone();
                let code = callback.wait(&state, language, CALLBACK_TIMEOUT).await?;
                Ok::<_, Error>((code, verifier, redirect_uri))
            } => result?,
        };
        // Read the exchange response even if cancelled in flight so any issued refresh token can be revoked.
        let (user, tokens) = match client
            .desktop_exchange(&code, &verifier, &redirect_uri)
            .await
        {
            Err(_) if attempt.cancellation.has_changed().is_err() => {
                return Err(language.error(CANCELLED));
            }
            result => result?,
        };
        session.commit_passkey(&mut attempt, &user, tokens).await?;
        Ok(user)
    }
}

fn random_url_token() -> String {
    let mut bytes = [0; 32];
    bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    URL_SAFE_NO_PAD.encode(bytes)
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn browser_url(
    origin: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
    language: Language,
) -> Result<Url> {
    let mut url = Url::parse(&format!("{origin}/desktop-auth"))
        .map_err(|_| language.error(INVALID_CALLBACK))?;
    url.query_pairs_mut()
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("lang", language.primary(("zh", "en")));
    Ok(url)
}

struct Loopback {
    listener: TcpListener,
    redirect_uri: String,
}

impl Loopback {
    async fn bind() -> Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(loopback_error)?;
        let address = listener.local_addr().map_err(loopback_error)?;
        Ok(Self {
            listener,
            redirect_uri: format!("http://{address}{CALLBACK_PATH}"),
        })
    }

    async fn wait(self, state: &str, language: Language, max_wait: Duration) -> Result<String> {
        timeout(max_wait, async move {
            let listener = self.listener;
            let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
            let state: Arc<str> = Arc::from(state);
            // Dropping the set also aborts its tasks on cancellation or timeout.
            let mut connections = JoinSet::new();
            let (mut socket, callback) = loop {
                tokio::select! {
                    biased;
                    joined = connections.join_next(), if !connections.is_empty() => {
                        if let Some(Ok(Some(callback))) = joined {
                            break callback;
                        }
                    }
                    accepted = async {
                        let permit = permits.clone().acquire_owned().await.expect("semaphore is open");
                        let (socket, _) = listener.accept().await.map_err(loopback_error)?;
                        Ok::<_, Error>((socket, permit))
                    } => {
                        let (socket, permit) = accepted?;
                        let state = state.clone();
                        connections.spawn(async move {
                            let _permit = permit;
                            timeout(CONNECTION_TIMEOUT, handle_connection(socket, &state, language))
                                .await.ok().flatten()
                        });
                    }
                }
            };
            drop(listener);
            drop(connections);
            let (status, message) = match &callback {
                Ok(_) => ("200 OK", VERIFIED),
                Err(message) => ("400 Bad Request", *message),
            };
            let _ = timeout(CONNECTION_TIMEOUT, write_page(&mut socket, status, message, language)).await;
            callback.map_err(|message| language.error(message))
        })
        .await
        .map_err(|_| language.error(TIMED_OUT))?
    }
}

fn loopback_error(error: io::Error) -> Error {
    Error::Network(crate::tr_fmt!(
        "本地 Passkey 回调失败：{error}",
        "Local Passkey callback failed: {error}"
    ))
}

#[derive(Debug, PartialEq, Eq)]
enum Callback {
    Ignore,
    Invalid,
    Denied(Message),
    Code(String),
}

fn parse_callback(headers: &[u8], expected_state: &str) -> Callback {
    let Some(line) = headers
        .split(|&byte| byte == b'\n')
        .next()
        .and_then(|line| line.strip_suffix(b"\r"))
        .and_then(|line| std::str::from_utf8(line).ok())
    else {
        return Callback::Invalid;
    };
    let mut parts = line.split(' ');
    let (Some(method), Some(target), Some("HTTP/1.0" | "HTTP/1.1"), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Callback::Invalid;
    };
    if !target.starts_with('/')
        || target.contains('#')
        || !target.bytes().all(|b| b.is_ascii_graphic())
    {
        return Callback::Invalid;
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != CALLBACK_PATH {
        return Callback::Ignore;
    }
    if method != "GET" {
        return Callback::Invalid;
    }

    let mut url = Url::parse("http://127.0.0.1/callback").expect("valid loopback URL");
    url.set_query(Some(query));
    let (mut state, mut code, mut error) = (None, None, None);
    for (name, value) in url.query_pairs() {
        let slot = match name.as_ref() {
            "state" => &mut state,
            "code" => &mut code,
            "error" => &mut error,
            _ => continue,
        };
        if slot.replace(value).is_some() {
            return Callback::Invalid;
        }
    }
    if !state.is_some_and(|state| state_matches(expected_state, &state)) {
        return Callback::Invalid;
    }
    if let Some(error) = error {
        return Callback::Denied(desktop_auth_error(&error).unwrap_or(BROWSER_ERROR));
    }
    match code {
        Some(code) if !code.is_empty() => Callback::Code(code.into_owned()),
        _ => Callback::Invalid,
    }
}

fn state_matches(expected: &str, provided: &str) -> bool {
    // The length of the generated state is public. Read every byte of a
    // same-length candidate and inhibit an optimizer shortcut on mismatches.
    if expected.len() != provided.len() {
        return false;
    }
    let mut difference = 0;
    for (a, b) in expected.bytes().zip(provided.bytes()) {
        difference |= std::hint::black_box(a ^ b);
    }
    difference == 0
}

async fn read_headers<'a>(socket: &mut TcpStream, buffer: &'a mut [u8]) -> io::Result<&'a [u8]> {
    let mut used = 0_usize;
    while used < buffer.len() {
        let scan_start = used.saturating_sub(3);
        let bytes = socket.read(&mut buffer[used..]).await?;
        if bytes == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        used += bytes;
        if let Some(end) = buffer[scan_start..used]
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
        {
            return Ok(&buffer[..scan_start + end + 4]);
        }
    }
    Err(io::ErrorKind::InvalidData.into())
}

async fn handle_connection(
    mut socket: TcpStream,
    state: &str,
    language: Language,
) -> Option<(TcpStream, std::result::Result<String, Message>)> {
    let mut buffer = [0; MAX_HEADER_BYTES];
    let callback = match read_headers(&mut socket, &mut buffer).await {
        Ok(headers) => parse_callback(headers, state),
        Err(error) if error.kind() == io::ErrorKind::InvalidData => Callback::Invalid,
        Err(_) => return None,
    };
    match callback {
        Callback::Ignore => {
            let _ = socket.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n").await;
            None
        }
        Callback::Invalid => {
            write_page(&mut socket, "400 Bad Request", INVALID_CALLBACK, language).await;
            None
        }
        Callback::Denied(message) => Some((socket, Err(message))),
        Callback::Code(code) => Some((socket, Ok(code))),
    }
}

async fn write_page(socket: &mut TcpStream, status: &str, message: Message, language: Language) {
    let body = response_page(message, language);
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Connection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         Content-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n\r\n{body}",
        body.len(),
    );
    let _ = socket.write_all(response.as_bytes()).await;
}

fn response_page(title: Message, language: Language) -> String {
    let alternate = Language {
        english: !language.english,
    };
    let primary_lang = language.primary(("zh-CN", "en"));
    let alternate_lang = alternate.primary(("zh-CN", "en"));
    format!(
        "<!doctype html>\n<html lang=\"{primary_lang}\"><meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta name=\"color-scheme\" content=\"light dark\"><title>Cloudborne</title>\n\
         <main><h1>{}</h1><p>{}</p><section lang=\"{alternate_lang}\"><h2>{}</h2><p>{}</p></section></main></html>",
        language.primary(title),
        language.primary(RETURN_TO_APP),
        alternate.primary(title),
        alternate.primary(RETURN_TO_APP),
    )
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Arc;

    use serde_json::{json, Value};
    use tokio::sync::oneshot;
    use tokio::task::JoinHandle;

    use super::*;
    use crate::api::test_relay::{ok, serve};
    use crate::api::Tokens;
    use crate::session::FileStore;

    const TEST_TIMEOUT: Duration = Duration::from_secs(5);
    const STATE: &str = "test-state";
    const ENGLISH: Language = Language { english: true };

    #[test]
    fn commit_gate_rejects_stale_ids_and_finalizes_the_current_attempt() {
        let auth = SharedDesktopAuth::default();
        let stale = auth.begin(Some("en"));
        let current = auth.begin(Some("en"));
        assert!(current.attempt_id > stale.attempt_id);
        let error = stale
            .commit(|| panic!("stale commit entered the session write"))
            .unwrap_err();
        assert_eq!(error.to_string(), CANCELLED.1);
        drop(stale);
        let mut committed = false;
        current
            .commit(|| {
                committed = true;
                Ok(())
            })
            .unwrap();
        assert!(committed);
        assert!(auth.attempts.lock().unwrap().active.is_none());
    }

    #[test]
    fn pkce_s256_matches_rfc_7636_and_tokens_use_unpadded_base64url() {
        // RFC 7636, Appendix B.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let state = random_url_token();
        let verifier = random_url_token();
        assert_ne!(state, verifier);
        for token in [state, verifier] {
            assert_eq!(token.len(), 43);
            assert_eq!(URL_SAFE_NO_PAD.decode(&token).unwrap().len(), 32);
        }
    }

    #[test]
    fn parses_only_exact_callback_get_with_unique_params_and_matching_state() {
        let parse = |line: &str| parse_callback(format!("{line}\r\n\r\n").as_bytes(), STATE);
        assert_eq!(
            parse("GET /callback?code=some%2Bcode&state=test%2Dstate HTTP/1.1"),
            Callback::Code("some+code".into())
        );
        assert_eq!(parse("GET /favicon.ico HTTP/1.1"), Callback::Ignore);
        for target in ["/foo/../callback", "/call%62ack", "/callback/", "/another"] {
            assert_eq!(
                parse(&format!("GET {target}?code=abc&state=test-state HTTP/1.0")),
                Callback::Ignore
            );
        }
        for request in [
            "POST /callback?code=abc&state=test-state HTTP/1.1",
            "GET /callback?code=abc&state=best-state HTTP/1.1",
            "GET /callback?code=abc&state=test-statE HTTP/1.1",
            "GET /callback?code=abc&state=test-state-long HTTP/1.1",
            "GET /callback?code=abc HTTP/1.1",
            "GET /callback?code=&state=test-state HTTP/1.1",
            "GET /callback?code=abc&code=def&state=test-state HTTP/1.1",
            "GET /callback?code=abc&state=test-state&state=test-state HTTP/1.1",
            "GET /callback?error=PASSKEY_DISABLED&state=wrong HTTP/1.1",
            "GET /callback?error=PASSKEY_DISABLED HTTP/1.1",
            "GET http://127.0.0.1/callback?code=abc&state=test-state HTTP/1.1",
            "GET /callback?code=abc&state=test-state#fragment HTTP/1.1",
            "GET /callback?code=abc&state=test-state HTTP/1.1\rmalformed",
        ] {
            assert_eq!(parse(request), Callback::Invalid, "{request}");
        }
        assert_eq!(
            parse("GET /callback?error=PASSKEY_DISABLED&state=test-state HTTP/1.1"),
            Callback::Denied(desktop_auth_error("PASSKEY_DISABLED").unwrap())
        );
        assert_eq!(
            parse("GET /callback?error=unknown&state=test-state HTTP/1.1"),
            Callback::Denied(BROWSER_ERROR)
        );
    }

    async fn connect(redirect: &str) -> TcpStream {
        let url = Url::parse(redirect).unwrap();
        assert_eq!(url.scheme(), "http");
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        assert_eq!(url.path(), CALLBACK_PATH);
        TcpStream::connect(("127.0.0.1", url.port().unwrap()))
            .await
            .unwrap()
    }

    async fn read_response(mut socket: TcpStream) -> String {
        let mut response = String::new();
        timeout(TEST_TIMEOUT, socket.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        response
    }

    async fn request(redirect: &str, target: &str) -> String {
        let mut socket = connect(redirect).await;
        socket
            .write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
            .await
            .unwrap();
        read_response(socket).await
    }

    async fn assert_closed(redirect: &str) {
        let port = Url::parse(redirect).unwrap().port().unwrap();
        assert_eq!(
            TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::ConnectionRefused
        );
    }

    #[tokio::test]
    async fn listener_ignores_favicon_and_rejects_bad_state_and_oversize_headers_then_accepts_fragments(
    ) {
        let callback = Loopback::bind().await.unwrap();
        let redirect = callback.redirect_uri.clone();
        let callback = tokio::spawn(callback.wait(STATE, ENGLISH, TEST_TIMEOUT));
        assert!(request(&redirect, "/favicon.ico")
            .await
            .starts_with("HTTP/1.1 204 No Content\r\n"));
        let invalid = request(&redirect, "/callback?code=test-code&state=best-state").await;
        assert!(invalid.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert!(invalid.contains(INVALID_CALLBACK.0) && invalid.contains(INVALID_CALLBACK.1));

        let mut oversized = connect(&redirect).await;
        let mut headers =
            b"GET /callback?code=test-code&state=test-state HTTP/1.1\r\nX-Long: ".to_vec();
        headers.resize(MAX_HEADER_BYTES, b'a');
        oversized.write_all(&headers).await.unwrap();
        assert!(read_response(oversized)
            .await
            .starts_with("HTTP/1.1 400 Bad Request\r\n"));

        let mut socket = connect(&redirect).await;
        let mut available = [0; 1];
        socket
            .write_all(b"GET /callback?code=test-code&sta")
            .await
            .unwrap();
        assert!(
            timeout(Duration::from_millis(20), socket.read(&mut available))
                .await
                .is_err()
        );
        socket
            .write_all(b"te=test-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r")
            .await
            .unwrap();
        assert!(
            timeout(Duration::from_millis(20), socket.read(&mut available))
                .await
                .is_err()
        );
        socket.write_all(b"\n").await.unwrap();
        let response = read_response(socket).await;
        assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(response.contains(RETURN_TO_APP.0) && response.contains(RETURN_TO_APP.1));
        assert_eq!(callback.await.unwrap().unwrap(), "test-code");
        assert_closed(&redirect).await;
    }

    #[tokio::test]
    async fn idle_preconnect_does_not_delay_a_valid_callback_and_is_closed() {
        let callback = Loopback::bind().await.unwrap();
        let redirect = callback.redirect_uri.clone();
        let idle = connect(&redirect).await;
        let callback = tokio::spawn(callback.wait(STATE, ENGLISH, TEST_TIMEOUT));
        timeout(Duration::from_millis(500), async {
            let response = request(&redirect, "/callback?code=test-code&state=test-state").await;
            assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
            assert_eq!(callback.await.unwrap().unwrap(), "test-code");
            assert!(read_response(idle).await.is_empty());
        })
        .await
        .expect("valid callback and idle connection teardown took too long");
        assert_closed(&redirect).await;
    }

    #[tokio::test]
    async fn verified_browser_error_returns_localized_html_and_ends_attempt() {
        let callback = Loopback::bind().await.unwrap();
        let redirect = callback.redirect_uri.clone();
        let callback =
            tokio::spawn(callback.wait(STATE, Language::new(Some("zh-CN")), TEST_TIMEOUT));
        let response = request(
            &redirect,
            "/callback?error=PASSKEY_DISABLED&state=test-state",
        )
        .await;
        let (zh, en) = desktop_auth_error("PASSKEY_DISABLED").unwrap();
        assert!(response.starts_with("HTTP/1.1 400 Bad Request\r\n"));
        assert!(
            response.contains("<html lang=\"zh-CN\">")
                && response.contains(zh)
                && response.contains(en)
        );
        assert_eq!(callback.await.unwrap().unwrap_err().to_string(), zh);
        assert_closed(&redirect).await;
    }

    #[tokio::test]
    async fn timeout_closes_listener_with_the_localized_error() {
        assert_eq!(CALLBACK_TIMEOUT, Duration::from_secs(180));
        let callback = Loopback::bind().await.unwrap();
        let redirect = callback.redirect_uri.clone();
        let idle = connect(&redirect).await;
        let error = callback
            .wait(STATE, ENGLISH, Duration::from_millis(20))
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), TIMED_OUT.1);
        assert!(timeout(Duration::from_millis(500), read_response(idle))
            .await
            .unwrap()
            .is_empty());
        assert_closed(&redirect).await;
    }

    async fn start(
        auth: Arc<SharedDesktopAuth>,
        origin: &str,
        lang: &'static str,
    ) -> (Url, JoinHandle<Result<(User, Tokens)>>) {
        let dir = tempfile::tempdir().unwrap();
        let session = crate::session::tests::session(dir.path(), origin);
        let (opened, browser) = oneshot::channel();
        let task = tokio::spawn(async move {
            let user = auth
                .begin(Some(lang))
                .sign_in(&session, |url| {
                    opened.send(url).unwrap();
                    Ok(())
                })
                .await?;
            assert_eq!(session.active().await, Some(user.id));
            let store = FileStore::new(dir.path().into());
            let tokens = crate::accounts::load_tokens(&store, user.id)
                .unwrap()
                .unwrap();
            Ok((user, tokens))
        });
        (timeout(TEST_TIMEOUT, browser).await.unwrap().unwrap(), task)
    }

    fn browser_params(url: &Url) -> HashMap<String, String> {
        url.query_pairs().into_owned().collect()
    }

    #[tokio::test]
    async fn cancellation_and_replacement_close_listeners_even_during_partial_reads() {
        let auth = Arc::new(SharedDesktopAuth::default());
        let (first, first_task) = start(auth.clone(), "http://127.0.0.1", "en").await;
        let params = browser_params(&first);
        let first_redirect = &params["redirect_uri"];
        let mut socket = connect(first_redirect).await;
        socket
            .write_all(b"GET /callback?code=partial")
            .await
            .unwrap();
        assert!(request(first_redirect, "/favicon.ico")
            .await
            .starts_with("HTTP/1.1 204"));
        let (second, second_task) = start(auth.clone(), "http://127.0.0.1", "zh").await;
        let error = timeout(TEST_TIMEOUT, first_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(error.to_string(), CANCELLED.1);
        assert!(timeout(Duration::from_millis(500), read_response(socket))
            .await
            .unwrap()
            .is_empty());
        assert_closed(first_redirect).await;

        let params = browser_params(&second);
        let second_redirect = &params["redirect_uri"];
        let idle = connect(second_redirect).await;
        assert!(request(second_redirect, "/favicon.ico")
            .await
            .starts_with("HTTP/1.1 204"));
        auth.cancel();
        auth.cancel();
        let error = timeout(TEST_TIMEOUT, second_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(error.to_string(), CANCELLED.0);
        assert!(timeout(Duration::from_millis(500), read_response(idle))
            .await
            .unwrap()
            .is_empty());
        assert_closed(second_redirect).await;
    }

    #[tokio::test]
    async fn browser_callback_exchanges_the_code_and_matching_verifier_with_the_mock_relay() {
        let (origin, seen) = serve(vec![ok(json!({
            "access_token": "dummy-access",
            "refresh_token": "dummy-refresh",
            "user": {"id": 21, "email": "passkey@example.com"}
        }))])
        .await;
        let auth = Arc::new(SharedDesktopAuth::default());
        let (browser, task) = start(auth.clone(), &origin, "en-US").await;
        assert!(browser.as_str().starts_with(&format!(
            "{origin}/desktop-auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A"
        )));
        let params = browser_params(&browser);
        assert_eq!(params.len(), 5);
        assert_eq!(params["code_challenge_method"], "S256");
        assert_eq!(params["lang"], "en");
        assert_eq!(URL_SAFE_NO_PAD.decode(&params["state"]).unwrap().len(), 32);
        let redirect = &params["redirect_uri"];
        let target = format!("/callback?code=relay-code&state={}", params["state"]);
        let response = request(redirect, &target).await;
        assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(!response.contains(&params["state"]) && !response.contains("relay-code"));
        let (user, tokens) = timeout(TEST_TIMEOUT, task).await.unwrap().unwrap().unwrap();
        assert_eq!(user.id, 21);
        assert_eq!(tokens.access_token, "dummy-access");
        assert_eq!(tokens.refresh_token.as_deref(), Some("dummy-refresh"));
        assert_closed(redirect).await;
        assert!(auth.attempts.lock().unwrap().active.is_none());

        let requests = timeout(TEST_TIMEOUT, seen).await.unwrap().unwrap();
        let (headers, body) = requests[0].split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("POST /api/v1/auth/desktop/exchange HTTP/1.1\r\n"));
        assert!(headers
            .lines()
            .any(|line| line.starts_with("user-agent: CloudborneDesktop/")
                && line.ends_with("; device=test-device)")));
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!(body["code"], "relay-code");
        assert_eq!(body["redirect_uri"], redirect.as_str());
        let verifier = body["code_verifier"].as_str().unwrap();
        assert_eq!(verifier.len(), 43);
        assert_eq!(URL_SAFE_NO_PAD.decode(verifier).unwrap().len(), 32);
        assert_eq!(pkce_challenge(verifier), params["code_challenge"]);
    }
}
