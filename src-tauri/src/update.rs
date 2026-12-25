//! In-memory update staging and in-place installation on macOS.
//!
//! The updater plugin installs by swapping the whole `Cloudborne.app` for the
//! new one. The Dock keeps pinned apps by file identity, not by path, so after
//! that swap it no longer recognises the running app as the pinned one and
//! shows it a second time until the Dock restarts. Here the bundle directory
//! stays put and only its `Contents` is exchanged, so the Dock entry, Finder
//! aliases and Login Items all keep pointing at the same `Cloudborne.app`.
//!
//! The plugin still finds, downloads and signature-checks the update; only the
//! last step is ours. Elsewhere (Windows) its own install is used unchanged.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use reqwest::Url;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

use crate::agent::{Runs, SharedRuns};
use crate::error::{Error, Result};
use crate::lang::tr;
use crate::session::Session;
use crate::station::{NetworkConfig, NetworkMode};

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(60);

enum UpdateProxy {
    Direct,
    System,
    Custom(Url),
}

impl UpdateProxy {
    fn parse(network: &NetworkConfig) -> Result<Self> {
        match network.mode {
            NetworkMode::Direct => Ok(Self::Direct),
            NetworkMode::System => Ok(Self::System),
            NetworkMode::Custom => {
                let invalid = || Error::Config(tr("请输入有效的 HTTP(S) 代理地址", "Invalid HTTP(S) proxy URL").into());
                let url = Url::parse(network.proxy_url.as_deref().unwrap_or("").trim()).map_err(|_| invalid())?;
                if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
                    return Err(invalid());
                }
                Ok(Self::Custom(url))
            }
        }
    }

    // Always replace both fields. The plugin gives no_proxy precedence over proxy.
    fn apply(self, proxy: &mut Option<Url>, no_proxy: &mut bool) {
        (*proxy, *no_proxy) = match self {
            Self::Direct => (None, true),
            Self::System => (None, false),
            Self::Custom(url) => (Some(url), false),
        };
    }
}

async fn check(app: &AppHandle, session: &Session) -> Result<Option<Update>> {
    let proxy = UpdateProxy::parse(&session.current().await.client.network)?;
    let builder = app.updater_builder();
    let builder = match proxy {
        UpdateProxy::Direct => builder.no_proxy(),
        UpdateProxy::System => builder,
        UpdateProxy::Custom(url) => builder.proxy(url),
    };
    builder
        .timeout(CHECK_TIMEOUT)
        .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT).read_timeout(READ_TIMEOUT))
        .build()
        .map_err(|e| Error::Other(e.to_string()))?
        .check()
        .await
        .map_err(|e| Error::Network(e.to_string()))
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum UpdateEvent {
    Started { content_length: Option<u64> },
    Progress { chunk_length: usize },
    Finished,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct UpdateCheckResult {
    pub version: String,
    pub downloaded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UpdateInstallOutcome {
    Installed { version: String },
    DeferredBusy,
    NoUpdate,
    VersionChanged { version: String, downloaded: bool },
}

pub type SharedUpdater = Arc<UpdaterState>;

#[derive(Default)]
pub struct UpdaterState {
    // Hold through network I/O and install so a waiting caller reuses the verified bytes.
    pending: Mutex<Option<Pending>>,
}

struct Pending {
    update: Update,
    bytes: Option<Vec<u8>>,
}

type Target<'a> = (&'a str, &'a str, &'a Url);

fn target(update: &Update) -> Target<'_> {
    (&update.version, &update.signature, &update.download_url)
}

fn reuse_bytes(previous: Target<'_>, next: Option<Target<'_>>, bytes: Option<Vec<u8>>) -> Option<Vec<u8>> {
    bytes.filter(|_| Some(previous) == next)
}

impl Pending {
    fn result(&self) -> UpdateCheckResult {
        UpdateCheckResult { version: self.update.version.clone(), downloaded: self.bytes.is_some() }
    }
}

#[tauri::command]
pub async fn update_check(
    app: AppHandle, session: State<'_, Session>, updater: State<'_, SharedUpdater>,
) -> Result<Option<UpdateCheckResult>> {
    let mut pending = updater.pending.lock().await;
    let next = check(&app, &session).await?;
    let bytes = pending.take().and_then(|old| {
        reuse_bytes(target(&old.update), next.as_ref().map(target), old.bytes)
    });
    *pending = next.map(|update| Pending { update, bytes });
    Ok(pending.as_ref().map(Pending::result))
}

async fn stage<'a>(
    pending: &'a mut Option<Pending>, app: &AppHandle, session: &Session, on_event: &Channel<UpdateEvent>,
) -> Result<(&'a Update, &'a [u8])> {
    if pending.is_none() {
        *pending = check(app, session).await?.map(|update| Pending { update, bytes: None });
    }
    let pending = pending.as_mut()
        .ok_or_else(|| Error::Other(tr("已经是最新版本", "Already up to date").into()))?;
    let bytes = stage_bytes(&mut pending.bytes, download(&mut pending.update, session, on_event), on_event).await?;
    Ok((&pending.update, bytes))
}

async fn stage_bytes<'a>(
    slot: &'a mut Option<Vec<u8>>,
    fetch: impl Future<Output = Result<Vec<u8>>>,
    on_event: &Channel<UpdateEvent>,
) -> Result<&'a [u8]> {
    let bytes = match slot {
        Some(bytes) => bytes,
        None => slot.insert(fetch.await?),
    };
    let _ = on_event.send(UpdateEvent::Finished);
    Ok(bytes)
}

#[tauri::command]
pub async fn update_download(
    app: AppHandle, session: State<'_, Session>, updater: State<'_, SharedUpdater>, on_event: Channel<UpdateEvent>,
) -> Result<UpdateCheckResult> {
    let mut pending = updater.pending.lock().await;
    let (update, _) = stage(&mut pending, &app, &session, &on_event).await?;
    Ok(UpdateCheckResult { version: update.version.clone(), downloaded: true })
}

#[tauri::command]
pub async fn update_install(
    app: AppHandle, session: State<'_, Session>, updater: State<'_, SharedUpdater>, runs: State<'_, SharedRuns>,
    auto: Option<bool>, expected_version: Option<String>, on_event: Channel<UpdateEvent>,
) -> Result<UpdateInstallOutcome> {
    if auto == Some(true) && runs.has_active() {
        return Ok(UpdateInstallOutcome::DeferredBusy);
    }
    let mut pending = updater.pending.lock().await;
    if auto == Some(true) && runs.has_active() {
        return Ok(UpdateInstallOutcome::DeferredBusy);
    }
    if pending.is_none() {
        *pending = check(&app, &session).await?.map(|update| Pending { update, bytes: None });
    }
    let Some(entry) = pending.as_mut() else {
        return if auto == Some(true) {
            Ok(UpdateInstallOutcome::NoUpdate)
        } else {
            Err(Error::Other(tr("已经是最新版本", "Already up to date").into()))
        };
    };
    if let Some(outcome) = check_expected_version(&entry.update.version, entry.bytes.is_some(), expected_version.as_deref()) {
        return Ok(outcome);
    }
    let version = entry.update.version.clone();
    let prepare = async {
        let bytes = stage_bytes(&mut entry.bytes, download(&mut entry.update, &session, &on_event), &on_event).await?;
        Ok((&entry.update, bytes))
    };
    guarded_install(auto, &runs, version, prepare, |(update, bytes)| install(update, bytes)).await
}

#[tauri::command]
pub fn update_prepare_relaunch(runs: State<'_, SharedRuns>) -> bool {
    let Some(mut guard) = runs.try_begin_auto_update() else {
        return false;
    };
    guard.commit_installed();
    true
}

#[tauri::command]
pub fn update_abort_relaunch(runs: State<'_, SharedRuns>) {
    runs.release_auto_update();
}

fn check_expected_version(
    actual_version: &str, downloaded: bool, expected_version: Option<&str>,
) -> Option<UpdateInstallOutcome> {
    let expected = expected_version?;
    (actual_version != expected).then(|| UpdateInstallOutcome::VersionChanged {
        version: actual_version.to_owned(),
        downloaded,
    })
}

async fn guarded_install<T>(
    auto: Option<bool>,
    runs: &Runs,
    version: String,
    prepare: impl Future<Output = Result<T>>,
    apply: impl FnOnce(T) -> Result<()>,
) -> Result<UpdateInstallOutcome> {
    // A turn may have started while another command held the lock.
    if auto == Some(true) && runs.has_active() {
        return Ok(UpdateInstallOutcome::DeferredBusy);
    }
    let staged = prepare.await?;
    if auto == Some(true) {
        let Some(mut guard) = runs.try_begin_auto_update() else {
            return Ok(UpdateInstallOutcome::DeferredBusy);
        };
        apply(staged)?;
        guard.commit_installed();
        return Ok(UpdateInstallOutcome::Installed { version });
    }
    apply(staged)?;
    Ok(UpdateInstallOutcome::Installed { version })
}

async fn download(update: &mut Update, session: &Session, on_event: &Channel<UpdateEvent>) -> Result<Vec<u8>> {
    let proxy = UpdateProxy::parse(&session.current().await.client.network)?;
    proxy.apply(&mut update.proxy, &mut update.no_proxy);
    // Keep configure_client's connect and per-read limits without a total deadline.
    update.timeout = None;
    let mut started = false;
    update
        .download(
            |chunk, total| {
                if !started {
                    started = true;
                    let _ = on_event.send(UpdateEvent::Started { content_length: total });
                }
                let _ = on_event.send(UpdateEvent::Progress { chunk_length: chunk });
            },
            // This callback runs before signature verification.
            || {},
        )
        .await
        .map_err(|e| Error::Network(e.to_string()))
}

#[cfg(test)]
mod updater_tests {
    use super::*;
    use crate::agent::{reserve, store::Owner};
    use serde_json::json;

    #[test]
    fn only_the_same_release_keeps_verified_bytes() {
        let url = Url::parse("https://updates.example/app").unwrap();
        let other = Url::parse("https://updates.example/rebuilt").unwrap();
        let previous = ("2.0.4", "signature", &url);
        let bytes = Some(vec![1, 2, 3]);
        assert_eq!(reuse_bytes(previous, Some(previous), bytes.clone()), bytes);
        assert_eq!(reuse_bytes(previous, Some(previous), None), None);
        for next in [
            None,
            Some(("2.0.5", "signature", &url)),
            Some(("2.0.4", "changed", &url)),
            Some(("2.0.4", "signature", &other)),
        ] {
            assert_eq!(reuse_bytes(previous, next, bytes.clone()), None);
        }
    }

    #[tokio::test]
    async fn only_verified_downloads_and_cache_hits_send_finished() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let events = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            tx.send(serde_json::from_str::<serde_json::Value>(&raw).unwrap()).unwrap();
            Ok(())
        });
        let mut slot = None;
        let failed = async { Err(Error::Network("bad signature".into())) };
        assert!(stage_bytes(&mut slot, failed, &events).await.is_err());
        assert!(slot.is_none());
        assert!(rx.try_recv().is_err());
        let first = stage_bytes(&mut slot, async { Ok(vec![42]) }, &events).await.unwrap();
        let ptr = first.as_ptr();
        let cached = stage_bytes(&mut slot, async { panic!("downloaded twice") }, &events).await.unwrap();
        assert_eq!(cached.as_ptr(), ptr);
        for _ in 0..2 {
            assert_eq!(rx.try_recv().unwrap(), json!({"event": "Finished"}));
        }
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn busy_auto_install_skips_preparation_but_manual_installs_proceed() {
        let runs = SharedRuns::default();
        let owner = Owner { account_id: 1, origin: "https://relay.example".into() };
        let _active = reserve(runs.clone(), &owner, "project").unwrap();
        let result = guarded_install(Some(true), &runs, "2.0.4".into(), async { panic!("busy download") }, |_: ()| {
            panic!("busy install")
        }).await.unwrap();
        assert_eq!(result, UpdateInstallOutcome::DeferredBusy);
        assert_eq!(serde_json::to_value(&result).unwrap(), json!({"kind": "deferred_busy"}));
        for auto in [None, Some(false)] {
            let mut installed = false;
            let result = guarded_install(auto, &runs, "2.0.4".into(), async { Ok(()) }, |()| {
                installed = true;
                Ok(())
            }).await.unwrap();
            assert!(installed);
            assert_eq!(result, UpdateInstallOutcome::Installed { version: "2.0.4".into() });
        }
    }

    #[tokio::test]
    async fn turn_starting_during_download_defers_and_preserves_bytes_for_retry() {
        let runs = SharedRuns::default();
        let owner = Owner { account_id: 1, origin: "https://relay.example".into() };
        let events = Channel::new(|_| Ok(()));
        let mut slot = None;
        let mut active = None;
        let fetch = async {
            active = Some(reserve(runs.clone(), &owner, "project")?);
            Ok(vec![42])
        };
        let prepare = stage_bytes(&mut slot, fetch, &events);
        let result = guarded_install(Some(true), &runs, "2.0.4".into(), prepare, |_| panic!("busy install")).await.unwrap();
        assert_eq!(result, UpdateInstallOutcome::DeferredBusy);
        assert_eq!(slot, Some(vec![42]));
        drop(active);
        let retry = stage_bytes(&mut slot, async { panic!("downloaded twice") }, &events);
        let result = guarded_install(Some(true), &runs, "2.0.4".into(), retry, |bytes| {
            assert_eq!(bytes, &[42]);
            // While `apply` runs, new agent reservations are atomically rejected (H-02).
            assert!(reserve(runs.clone(), &owner, "during-install").is_err());
            Ok(())
        }).await.unwrap();
        assert_eq!(result, UpdateInstallOutcome::Installed { version: "2.0.4".into() });
        // Post-install stays locked against late reservations until relaunch (or explicit abort).
        assert!(reserve(runs.clone(), &owner, "after-install").is_err());
        runs.release_auto_update();
        assert!(reserve(runs, &owner, "after-abort").is_ok());
    }

    #[tokio::test]
    async fn failed_auto_install_releases_reservation_lock_and_version_mismatch_is_reported() {
        let runs = SharedRuns::default();
        let owner = Owner { account_id: 1, origin: "https://relay.example".into() };
        let err = guarded_install(Some(true), &runs, "2.0.4".into(), async { Ok(()) }, |()| {
            assert!(reserve(runs.clone(), &owner, "during-failed-install").is_err());
            Err(Error::Other("permission denied".into()))
        }).await;
        assert!(err.is_err());
        assert!(reserve(runs, &owner, "after-failed-install").is_ok());

        assert_eq!(check_expected_version("2.0.4", true, Some("2.0.4")), None);
        assert_eq!(check_expected_version("2.0.5", false, None), None);
        assert_eq!(
            check_expected_version("2.0.5", false, Some("2.0.4")),
            Some(UpdateInstallOutcome::VersionChanged { version: "2.0.5".into(), downloaded: false }),
        );
    }

    #[test]
    fn proxy_switches_clear_previous_settings() {
        let mut proxy = None;
        let mut no_proxy = false;
        for (mode, input, expected, direct) in [
            (NetworkMode::Custom, " http://localhost:8080 ", Some("http://localhost:8080/"), false),
            (NetworkMode::Direct, "ignored", None, true),
            (NetworkMode::Custom, "https://proxy.example", Some("https://proxy.example/"), false),
            (NetworkMode::System, "ignored", None, false),
            (NetworkMode::Direct, "", None, true),
            (NetworkMode::System, "", None, false),
        ] {
            let config = NetworkConfig { mode, proxy_url: Some(input.into()) };
            UpdateProxy::parse(&config).unwrap().apply(&mut proxy, &mut no_proxy);
            assert_eq!(proxy.as_ref().map(Url::as_str), expected);
            assert_eq!(no_proxy, direct);
        }
    }

    #[test]
    fn custom_proxy_requires_http_or_https_with_a_host() {
        for input in [None, Some(" "), Some("http://"), Some("https://:1234"), Some("socks5://localhost")] {
            let config = NetworkConfig { mode: NetworkMode::Custom, proxy_url: input.map(String::from) };
            assert!(matches!(UpdateProxy::parse(&config), Err(Error::Config(_))));
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn install(update: &tauri_plugin_updater::Update, bytes: &[u8]) -> Result<()> {
    update.install(bytes).map_err(|e| Error::Other(e.to_string()))
}

#[cfg(target_os = "macos")]
fn install(update: &tauri_plugin_updater::Update, bytes: &[u8]) -> Result<()> {
    let bundle = macos::running_bundle()?;
    match macos::install_contents(&bundle, bytes) {
        Ok(()) => Ok(()),
        // Not ours to fix in place (another volume, no write access): the
        // plugin's install handles those, including the admin prompt.
        Err(macos::Failure::Unsupported(why)) => {
            log_fallback(&why);
            update.install(bytes).map_err(|e| Error::Other(e.to_string()))
        }
        Err(macos::Failure::Failed(e)) => Err(e),
    }
}

#[cfg(target_os = "macos")]
fn log_fallback(why: &str) {
    eprintln!("cloudborne update: replacing the whole bundle instead ({why})");
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::ffi::CString;
    use std::fs;
    use std::io::Cursor;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, Path, PathBuf};

    use flate2::read::GzDecoder;

    use crate::error::Error;

    pub enum Failure {
        /// This way cannot work here; the caller may try another.
        Unsupported(String),
        /// It was tried and failed; the installed app is as it was.
        Failed(Error),
    }

    /// The `.app` the running binary lives in (`…/X.app/Contents/MacOS/bin`).
    pub fn running_bundle() -> crate::error::Result<PathBuf> {
        let exe = std::env::current_exe().map_err(|e| Error::Other(e.to_string()))?;
        bundle_of(&exe).ok_or_else(|| Error::Other(format!("not inside an app bundle: {}", exe.display())))
    }

    pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
        let macos = exe.parent()?;
        let contents = macos.parent()?;
        let bundle = contents.parent()?;
        let named = |p: &Path, n: &str| p.components().next_back() == Some(Component::Normal(n.as_ref()));
        (named(macos, "MacOS") && named(contents, "Contents") && bundle.extension().is_some_and(|e| e == "app"))
            .then(|| bundle.to_path_buf())
    }

    /// Unpacks the update archive (`X.app/…`, as the bundler writes it) into a
    /// staging bundle next to `bundle`, then exchanges the two `Contents`
    /// directories. The old `Contents` ends up in the staging bundle, which is
    /// removed. `bundle` itself is never moved.
    pub fn install_contents(bundle: &Path, archive: &[u8]) -> Result<(), Failure> {
        let parent = bundle.parent().ok_or_else(|| Failure::Unsupported("bundle has no parent".into()))?;
        let dev = fs::symlink_metadata(bundle).map_err(|e| Failure::Unsupported(e.to_string()))?.dev();
        // The exchange is a rename, so staging has to be on the same volume;
        // next to the bundle always is, if we may write there.
        let stage = tempfile::Builder::new()
            .prefix(".cloudborne-update-")
            .tempdir_in(parent)
            .map_err(|e| Failure::Unsupported(format!("cannot stage next to {}: {e}", bundle.display())))?;
        if fs::metadata(stage.path()).map(|m| m.dev()).ok() != Some(dev) {
            return Err(Failure::Unsupported("staging is on another volume".into()));
        }

        let new_contents = unpack(archive, stage.path()).map_err(Failure::Failed)?;
        let old_contents = bundle.join("Contents");
        if fs::symlink_metadata(&old_contents).is_err() {
            return Err(Failure::Unsupported("installed bundle has no Contents".into()));
        }

        match swap(&new_contents, &old_contents) {
            Ok(()) => {}
            Err(e) if e.raw_os_error() == Some(libc::EACCES) || e.raw_os_error() == Some(libc::EPERM) => {
                return Err(Failure::Unsupported(format!("no permission: {e}")));
            }
            // File systems without the atomic swap (not APFS): two renames,
            // undoing the first if the second fails.
            Err(_) => {
                let aside = stage.path().join("previous-Contents");
                fs::rename(&old_contents, &aside).map_err(|e| Failure::Unsupported(e.to_string()))?;
                if let Err(e) = fs::rename(&new_contents, &old_contents) {
                    let _ = fs::rename(&aside, &old_contents);
                    return Err(Failure::Failed(Error::io(&old_contents, e)));
                }
            }
        }

        // Tell Launch Services and the Dock the bundle changed, so they reread
        // its Info.plist and icon. Failure here is cosmetic.
        let _ = std::process::Command::new("touch").arg(bundle).status();
        let _ = std::process::Command::new(
            "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
        )
        .args(["-f".as_ref(), bundle.as_os_str()])
        .status();
        Ok(())
    }

    /// Unpacks into `dir/X.app/…` and returns the `Contents` inside it.
    pub fn unpack(archive: &[u8], dir: &Path) -> crate::error::Result<PathBuf> {
        let mut tar = tar::Archive::new(GzDecoder::new(Cursor::new(archive)));
        tar.set_preserve_permissions(true);
        tar.set_overwrite(false);
        // `unpack_in` refuses entries that would land outside `dir`.
        for entry in tar.entries().map_err(|e| Error::io(dir, e))? {
            let mut entry = entry.map_err(|e| Error::io(dir, e))?;
            entry.unpack_in(dir).map_err(|e| Error::io(dir, e))?;
        }
        let mut apps = fs::read_dir(dir)
            .map_err(|e| Error::io(dir, e))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|e| e == "app"));
        let app = apps.next().ok_or_else(|| Error::Other("update archive holds no .app".into()))?;
        if apps.next().is_some() {
            return Err(Error::Other("update archive holds more than one .app".into()));
        }
        let contents = app.join("Contents");
        if !contents.join("Info.plist").is_file() {
            return Err(Error::Other("update archive's app has no Contents/Info.plist".into()));
        }
        Ok(contents)
    }

    /// Exchanges `a` and `b` in one step (APFS `RENAME_SWAP`).
    pub fn swap(a: &Path, b: &Path) -> std::io::Result<()> {
        let a = CString::new(a.as_os_str().as_bytes())?;
        let b = CString::new(b.as_os_str().as_bytes())?;
        // SAFETY: both are valid NUL-terminated strings that outlive the call.
        if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::macos::*;
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    fn archive(version: &str) -> Vec<u8> {
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let mut add = |path: &str, body: &[u8], mode: u32| {
            let mut h = tar::Header::new_gnu();
            h.set_size(body.len() as u64);
            h.set_mode(mode);
            h.set_cksum();
            tar.append_data(&mut h, path, body).unwrap();
        };
        add("Cloudborne.app/Contents/Info.plist", format!("<plist>{version}</plist>").as_bytes(), 0o644);
        add("Cloudborne.app/Contents/MacOS/cloudborne-desktop", version.as_bytes(), 0o755);
        tar.into_inner().unwrap().finish().unwrap()
    }

    fn installed(dir: &Path, version: &str) -> std::path::PathBuf {
        let app = dir.join("Cloudborne.app");
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        fs::write(app.join("Contents/Info.plist"), format!("<plist>{version}</plist>")).unwrap();
        fs::write(app.join("Contents/MacOS/cloudborne-desktop"), version).unwrap();
        app
    }

    #[test]
    fn keeps_the_bundle_and_replaces_its_contents() {
        let dir = tempfile::tempdir().unwrap();
        let app = installed(dir.path(), "0.9.3");
        let ino = fs::metadata(&app).unwrap().ino();

        assert!(install_contents(&app, &archive("0.9.4")).is_ok());

        // Same directory, so the Dock still recognises it; new files inside.
        assert_eq!(fs::metadata(&app).unwrap().ino(), ino);
        assert_eq!(fs::read_to_string(app.join("Contents/Info.plist")).unwrap(), "<plist>0.9.4</plist>");
        let bin = app.join("Contents/MacOS/cloudborne-desktop");
        assert_eq!(fs::read_to_string(&bin).unwrap(), "0.9.4");
        assert_eq!(fs::metadata(&bin).unwrap().mode() & 0o777, 0o755);
        // The staging bundle and the old Contents are gone.
        let left: Vec<_> = fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("Cloudborne.app")]);
    }

    #[test]
    fn leaves_the_app_alone_when_the_archive_is_bad() {
        let dir = tempfile::tempdir().unwrap();
        let app = installed(dir.path(), "0.9.3");
        assert!(matches!(install_contents(&app, b"not a tarball"), Err(Failure::Failed(_))));
        assert_eq!(fs::read_to_string(app.join("Contents/Info.plist")).unwrap(), "<plist>0.9.3</plist>");

        // An archive without Info.plist is refused before anything moves.
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let mut h = tar::Header::new_gnu();
        h.set_size(1);
        h.set_mode(0o644);
        h.set_cksum();
        tar.append_data(&mut h, "Cloudborne.app/Contents/x", &b"x"[..]).unwrap();
        let bad = tar.into_inner().unwrap().finish().unwrap();
        assert!(matches!(install_contents(&app, &bad), Err(Failure::Failed(_))));
        assert_eq!(fs::read_to_string(app.join("Contents/Info.plist")).unwrap(), "<plist>0.9.3</plist>");
    }

    #[test]
    fn finds_the_bundle_of_the_running_binary() {
        assert_eq!(
            bundle_of(Path::new("/Applications/Cloudborne.app/Contents/MacOS/cloudborne-desktop")),
            Some("/Applications/Cloudborne.app".into())
        );
        assert_eq!(bundle_of(Path::new("/usr/local/bin/cloudborne-desktop")), None);
        assert_eq!(bundle_of(Path::new("/x/target/debug/cloudborne-desktop")), None);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod real_archive {
    /// Runs the install against a real `Cloudborne.app.tar.gz` next to a copy of
    /// the app: `CB_UPDATE_DIR=<dir> cargo test real_archive -- --ignored`.
    #[test]
    #[ignore]
    fn installs_a_real_update() {
        use std::os::unix::fs::MetadataExt;
        let dir = std::path::PathBuf::from(std::env::var("CB_UPDATE_DIR").unwrap());
        let app = dir.join("Cloudborne.app");
        let ino = std::fs::metadata(&app).unwrap().ino();
        let bytes = std::fs::read(dir.join("Cloudborne.app.tar.gz")).unwrap();
        assert!(super::macos::install_contents(&app, &bytes).is_ok());
        assert_eq!(std::fs::metadata(&app).unwrap().ino(), ino);
    }
}
