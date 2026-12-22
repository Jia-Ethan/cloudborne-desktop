//! One-click installs. Script installers run in a visible terminal window so
//! the user can watch every step; nothing runs silently in the background.
//! ZCode ships as an installer package that we download and open.

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::{Error, Result};
use crate::lang::tr;
use crate::tools::ToolId;
use crate::tr_fmt;

// Kept in one place so a moved installer only needs a one-line change.
const CLAUDE_SH: &str = "curl -fsSL https://claude.ai/install.sh | bash";
const CLAUDE_PS: &str = "irm https://claude.ai/install.ps1 | iex";
const GROK_SH: &str = "curl -fsSL https://x.ai/cli/install.sh | bash";
const GROK_PS: &str = "irm https://x.ai/cli/install.ps1 | iex";
const PI_SH: &str = "curl -fsSL https://pi.dev/install.sh | sh";
const PI_PS: &str = "irm https://pi.dev/install.ps1 | iex";
const CODEX_NPM: &str = "npm install -g @openai/codex --registry=https://registry.npmmirror.com";
// DSH needs Node.js 22.19 or newer; npm reports an older one before installing.
const DSH_NPM: &str = "npm install -g @deepseek-ai/dsh --registry=https://registry.npmmirror.com";
const NODE_DOWNLOAD: &str = "https://nodejs.org/zh-cn/download";
const ZCODE_PAGE: &str = "https://zcode.z.ai/cn";
const ZCODE_CDN: &str = "https://cdn-zcode.z.ai/zcode/electron/releases";
// Used when the version cannot be read from the download page.
const ZCODE_FALLBACK_VERSION: &str = "3.14.5";

#[derive(Debug, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InstallStarted {
    /// A terminal window is running the installer.
    Terminal,
    /// The installer package was downloaded and opened.
    Package { path: String },
    /// A prerequisite is missing; the user was sent to its download page.
    NeedsNode,
}

#[cfg(any(target_os = "macos", windows))]
fn finished() -> &'static str {
    tr(
        "安装结束，可以关闭这个窗口，回到 Cloudborne 点「重新检测」。",
        "Done. You can close this window and click Re-check in Cloudborne.",
    )
}

fn script_for(tool: ToolId) -> Option<&'static str> {
    match (tool, cfg!(windows)) {
        (ToolId::Antigravity, false) => {
            Some("curl -fsSL https://antigravity.google/cli/install.sh | bash")
        }
        (ToolId::Antigravity, true) => Some("irm https://antigravity.google/cli/install.ps1 | iex"),
        (ToolId::Claude, false) => Some(CLAUDE_SH),
        (ToolId::Claude, true) => Some(CLAUDE_PS),
        (ToolId::Grok, false) => Some(GROK_SH),
        (ToolId::Grok, true) => Some(GROK_PS),
        (ToolId::Pi, false) => Some(PI_SH),
        (ToolId::Pi, true) => Some(PI_PS),
        (ToolId::Codex, _) => Some(CODEX_NPM),
        (ToolId::Dsh, _) => Some(DSH_NPM),
        (ToolId::Zcode, _) => None,
    }
}

pub async fn install(tool: ToolId, home: &Path, network: &crate::station::NetworkConfig) -> Result<InstallStarted> {
    if tool == ToolId::Zcode {
        let path = download_zcode(network).await?;
        open_path(&path)?;
        return Ok(InstallStarted::Package {
            path: path.display().to_string(),
        });
    }
    if matches!(tool, ToolId::Codex | ToolId::Dsh)
        && crate::tools::detect::find_binary(home, "npm").is_none()
    {
        open_url(NODE_DOWNLOAD)?;
        return Ok(InstallStarted::NeedsNode);
    }
    let script = script_for(tool).expect("non-zcode tools have scripts");
    run_in_terminal(tool, script)?;
    Ok(InstallStarted::Terminal)
}

#[cfg(target_os = "macos")]
fn run_in_terminal(tool: ToolId, script: &str) -> Result<()> {
    // Terminal starts a login shell, so the user's PATH (npm, nvm) applies.
    let banner = tr_fmt!(
        "echo '正在安装 {}…'; ",
        "echo 'Installing {}…'; ",
        tool.display_name()
    );
    let done = format!("; echo; echo '{}'", finished());
    let cmd = format!("{banner}{script}{done}");
    let osa = format!(
        "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
        cmd.replace('\\', "\\\\").replace('"', "\\\"")
    );
    Command::new("osascript")
        .arg("-e")
        .arg(osa)
        .spawn()
        .map_err(|e| Error::Other(tr_fmt!("无法打开终端：{e}", "Could not open Terminal: {e}")))?;
    Ok(())
}

#[cfg(any(windows, test))]
pub(crate) fn encoded(script: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    )
}

#[cfg(windows)]
fn run_in_terminal(tool: ToolId, script: &str) -> Result<()> {
    let cmd = format!(
        "Write-Host '{}'; {script}; Write-Host ''; Write-Host '{}'",
        tr_fmt!("正在安装 {}…", "Installing {}…", tool.display_name()),
        finished()
    );
    use std::os::windows::process::CommandExt;
    let mut ps = Command::new("powershell.exe");
    if let Ok(path) =
        std::env::join_paths(crate::tools::detect::search_path(&crate::tools::home_dir()))
    {
        ps.env("PATH", path);
    }
    ps.creation_flags(0x00000010) // CREATE_NEW_CONSOLE
        .args([
            "-NoExit",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded(&cmd),
        ])
        .spawn()
        .map_err(|e| {
            Error::Other(tr_fmt!(
                "无法打开 PowerShell：{e}",
                "Could not open PowerShell: {e}"
            ))
        })?;
    Ok(())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn run_in_terminal(_tool: ToolId, script: &str) -> Result<()> {
    for (term, flag) in [
        ("x-terminal-emulator", "-e"),
        ("gnome-terminal", "--"),
        ("konsole", "-e"),
        ("xterm", "-e"),
    ] {
        if Command::new(term)
            .args([
                flag,
                "bash",
                "-lc",
                &format!("{script}; read -rp 'Press Enter to close'"),
            ])
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
    }
    Err(Error::Other(
        tr("未找到终端", "No terminal emulator found").into(),
    ))
}

fn zcode_platform() -> Result<(&'static str, &'static str, &'static str)> {
    // (CDN dir, file suffix, extension)
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok(("macos-arm64", "mac-arm64", "dmg")),
        ("macos", _) => Ok(("macos-x64", "mac-x64", "dmg")),
        ("windows", "aarch64") => Ok(("windows-arm64", "win-arm64", "exe")),
        ("windows", _) => Ok(("windows-x64", "win-x64", "exe")),
        _ => Err(Error::Other(
            tr(
                "ZCode 没有这个系统的安装包",
                "ZCode has no installer for this system",
            )
            .into(),
        )),
    }
}

pub fn zcode_url(version: &str) -> Result<String> {
    let (dir, suffix, ext) = zcode_platform()?;
    Ok(format!(
        "{ZCODE_CDN}/{version}/{dir}/ZCode-{version}-{suffix}.{ext}"
    ))
}

/// Highest version referenced by the download page, if it can be read.
pub fn parse_zcode_version(html: &str) -> Option<String> {
    let marker = "/zcode/electron/releases/";
    let mut best: Option<(Vec<u32>, String)> = None;
    for (i, _) in html.match_indices(marker) {
        let rest = &html[i + marker.len()..];
        let v: String = rest
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        let parts: Vec<u32> = v.split('.').filter_map(|p| p.parse().ok()).collect();
        if parts.len() >= 3 && best.as_ref().map_or(true, |(b, _)| parts > *b) {
            best = Some((parts, v));
        }
    }
    best.map(|(_, v)| v)
}

async fn download_zcode(network: &crate::station::NetworkConfig) -> Result<PathBuf> {
    let http = network.builder()?.build().map_err(|e| Error::Network(e.to_string()))?;
    let version = match http.get(ZCODE_PAGE).send().await {
        Ok(r) => r.text().await.ok().and_then(|h| parse_zcode_version(&h)),
        Err(_) => None,
    }
    .unwrap_or_else(|| ZCODE_FALLBACK_VERSION.to_string());
    let url = zcode_url(&version)?;
    let name = url
        .rsplit('/')
        .next()
        .unwrap_or("ZCode-installer")
        .to_string();
    let dest = dirs::download_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(&name);
    if !dest.exists() {
        let resp = http
            .get(&url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| {
                Error::Network(tr_fmt!(
                    "下载 ZCode 失败：{e}",
                    "ZCode download failed: {e}"
                ))
            })?;
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| Error::Network(e.to_string()))?;
        let part = dest.with_extension("part");
        tokio::fs::write(&part, &bytes)
            .await
            .map_err(|e| Error::io(&part, e))?;
        tokio::fs::rename(&part, &dest)
            .await
            .map_err(|e| Error::io(&dest, e))?;
    }
    Ok(dest)
}

fn open_path(p: &Path) -> Result<()> {
    tauri_plugin_opener::open_path(p, None::<&str>).map_err(|e| Error::Other(e.to_string()))
}

fn open_url(u: &str) -> Result<()> {
    tauri_plugin_opener::open_url(u, None::<&str>).map_err(|e| Error::Other(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_is_utf16le() {
        use base64::Engine;
        let text = "安装 'a b' | iex";
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded(text))
            .unwrap();
        let units: Vec<_> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(String::from_utf16(&units).unwrap(), text);
    }

    #[test]
    fn picks_highest_zcode_version() {
        let html = r#"href="https://cdn-zcode.z.ai/zcode/electron/releases/3.10.1/macos-arm64/x.dmg"
            href="https://cdn-zcode.z.ai/zcode/electron/releases/3.14.5/windows-x64/y.exe"
            href="https://cdn-zcode.z.ai/zcode/electron/releases/3.9.0/linux-x64/z""#;
        assert_eq!(parse_zcode_version(html).as_deref(), Some("3.14.5"));
        assert_eq!(parse_zcode_version("nothing here"), None);
    }

    #[test]
    fn zcode_url_matches_cdn_layout() {
        let u = zcode_url("3.14.5").unwrap();
        assert!(u.starts_with("https://cdn-zcode.z.ai/zcode/electron/releases/3.14.5/"));
        assert!(u.ends_with(".dmg") || u.ends_with(".exe"));
    }
}
