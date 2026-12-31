//! Finds installed tools. Apps launched from Finder or the Start menu do not
//! inherit the user's shell PATH, so besides PATH we look in the places the
//! usual installers and Node version managers put binaries.

use std::path::{Path, PathBuf};

use super::ToolId;

fn exe(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// Directories that commonly hold CLI binaries but are often missing from a
/// GUI app's PATH.
pub fn extra_bin_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = vec![
        home.join(".local").join("bin"),
        home.join(".agy/bin"),
        home.join(".grok").join("bin"),
        home.join(".opencode").join("bin"),
        home.join(".local/share/opencode/bin"),
        home.join(".kimi").join("bin"),
        home.join(".pi").join("agent").join("bin"),
        home.join(".claude").join("local"),
        home.join(".volta").join("bin"),
        home.join(".asdf").join("shims"),
        home.join(".bun").join("bin"),
        home.join(".npm-global").join("bin"),
    ];
    if cfg!(windows) {
        dirs.extend(windows_bins(home, |key| {
            if std::env::var_os("CLOUDBORNE_HOME").is_some() {
                None
            } else {
                std::env::var_os(key).map(PathBuf::from)
            }
        }));
    } else {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    // nvm / fnm keep one bin dir per installed Node version.
    for root in [
        home.join(".nvm").join("versions").join("node"),
        home.join(".fnm").join("node-versions"),
        home.join("Library")
            .join("Application Support")
            .join("fnm")
            .join("node-versions"),
    ] {
        if let Ok(rd) = std::fs::read_dir(&root) {
            for v in rd.flatten() {
                dirs.push(v.path().join("bin"));
                dirs.push(v.path().join("installation").join("bin"));
            }
        }
    }
    dirs
}

fn windows_bins(home: &Path, env: impl Fn(&str) -> Option<PathBuf>) -> Vec<PathBuf> {
    let local = env("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"));
    let app = env("APPDATA").unwrap_or_else(|| home.join("AppData/Roaming"));
    let mut bins = vec![
        app.join("npm"),
        env("USERPROFILE")
            .unwrap_or_else(|| home.into())
            .join("scoop/shims"),
    ];
    bins.extend(
        [
            "Programs/nodejs",
            "pnpm",
            "Volta/bin",
            "Microsoft/WinGet/Links",
            "agy/bin",
            "Programs/claude",
            "AnthropicClaude",
        ]
        .map(|p| local.join(p)),
    );
    bins.extend(env("NVM_SYMLINK"));
    for root in env("NVM_HOME").into_iter().chain([app.join("nvm")]) {
        bins.extend(children(&root).filter(|p| {
            p.file_name()
                .is_some_and(|s| s.to_string_lossy().starts_with('v'))
        }));
    }
    for root in [&local, &app] {
        bins.extend(children(&root.join("fnm/node-versions")).map(|p| p.join("installation")));
    }
    bins.extend(children(&local.join("fnm_multishells")));
    bins
}

fn children(root: &Path) -> impl Iterator<Item = PathBuf> {
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
}

pub fn search_path(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| {
            std::env::split_paths(&p)
                .filter(|p| p.is_absolute())
                .collect()
        })
        .unwrap_or_default();
    for d in extra_bin_dirs(home) {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs
}

pub fn find_binary(home: &Path, name: &str) -> Option<PathBuf> {
    let file = exe(name);
    let mut names = vec![file];
    if cfg!(windows) {
        // npm installs .cmd shims on Windows.
        names.push(format!("{name}.cmd"));
    }
    search_path(home)
        .into_iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
        .or_else(|| {
            if !cfg!(windows) || std::env::var_os("CLOUDBORNE_HOME").is_some() {
                return None;
            }
            let mut cmd = std::process::Command::new("where.exe");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let out = cmd.arg(name).output().ok()?;
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(PathBuf::from)
                .find(|p| p.is_file() && p.is_absolute())
        })
}

fn zcode_app(home: &Path) -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        vec![
            PathBuf::from("/Applications/ZCode.app"),
            home.join("Applications").join("ZCode.app"),
        ]
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(|l| {
                vec![PathBuf::from(l)
                    .join("Programs")
                    .join("ZCode")
                    .join("ZCode.exe")]
            })
            .unwrap_or_default()
            .into_iter()
            .chain(
                std::env::var_os("ProgramFiles")
                    .map(|p| PathBuf::from(p).join("ZCode").join("ZCode.exe")),
            )
            .collect()
    } else {
        vec![]
    };
    candidates
        .into_iter()
        .find(|p| p.exists())
        // The Windows installer allows a user-selected directory.  Do not
        // assume it is on C: or under %LOCALAPPDATA%; the uninstaller entry
        // records the actual path (including paths on another drive).
        .or_else(|| zcode_registry_app())
}

#[cfg(windows)]
fn zcode_registry_app() -> Option<PathBuf> {
    use winreg::enums::{
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_32KEY, KEY_WOW64_64KEY,
    };
    use winreg::RegKey;

    const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
    const APP_PATHS: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths";

    // Electron-builder's NSIS package writes an uninstall entry.  Check both
    // registry views because 32-bit and 64-bit installers use different
    // views, and check both per-user and machine-wide installs.
    let roots = [
        RegKey::predef(HKEY_CURRENT_USER),
        RegKey::predef(HKEY_LOCAL_MACHINE),
    ];
    let views = [KEY_WOW64_64KEY, KEY_WOW64_32KEY];

    for root in &roots {
        for view in views {
            if let Ok(uninstall) = root.open_subkey_with_flags(UNINSTALL, KEY_READ | view) {
                for name in uninstall.enum_keys().flatten() {
                    let Ok(entry) = uninstall.open_subkey_with_flags(&name, KEY_READ | view) else {
                        continue;
                    };
                    let display_name = entry
                        .get_value::<String, _>("DisplayName")
                        .unwrap_or_default();
                    if !display_name.to_ascii_lowercase().contains("zcode") {
                        continue;
                    }
                    for value_name in [
                        "InstallLocation",
                        "DisplayIcon",
                        "ExecutablePath",
                        "UninstallString",
                    ] {
                        if let Ok(raw) = entry.get_value::<String, _>(value_name) {
                            if let Some(path) = existing_zcode_executable(&raw) {
                                return Some(path);
                            }
                        }
                    }
                }
            }

            // Some installers also register an App Paths entry.  It directly
            // contains the executable and is useful when the uninstall entry
            // is absent or stale.
            if let Ok(app_paths) = root.open_subkey_with_flags(APP_PATHS, KEY_READ | view) {
                for name in ["ZCode.exe", "zcode.exe"] {
                    if let Ok(entry) = app_paths.open_subkey_with_flags(name, KEY_READ | view) {
                        if let Ok(raw) = entry.get_value::<String, _>("") {
                            if let Some(path) = existing_zcode_executable(&raw) {
                                return Some(path);
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

#[cfg(not(windows))]
fn zcode_registry_app() -> Option<PathBuf> {
    None
}

/// Turn an installer registry value into an existing ZCode executable. Values
/// may be an install directory, a quoted executable, or an executable followed
/// by an icon index/arguments (for example `"D:\\zcode\\ZCode.exe",0`).
#[cfg(any(windows, test))]
fn existing_zcode_executable(raw: &str) -> Option<PathBuf> {
    let value = raw.trim();
    let path_text = if let Some(quoted) = value.strip_prefix('"') {
        quoted.split('"').next().unwrap_or(quoted)
    } else {
        value.split(',').next().unwrap_or(value).trim()
    };
    if path_text.is_empty() {
        return None;
    }
    let path = PathBuf::from(path_text);
    if path.is_file() {
        let is_zcode = path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| name.eq_ignore_ascii_case("ZCode.exe"))
            .is_some();
        return is_zcode.then_some(path);
    }
    let executable = if path.extension().is_some() {
        path.parent().unwrap_or(&path).join("ZCode.exe")
    } else {
        path.join("ZCode.exe")
    };
    executable.is_file().then_some(executable)
}

pub fn locate(tool: ToolId, home: &Path) -> Option<PathBuf> {
    locate_cli(tool, home).or_else(|| locate_desktop(tool, home))
}

pub fn locate_cli(tool: ToolId, home: &Path) -> Option<PathBuf> {
    let name = match tool {
        ToolId::Claude => "claude",
        ToolId::Codex => "codex",
        ToolId::Zcode => "zcode",
        ToolId::Antigravity => "agy",
        ToolId::Pi => "pi",
        ToolId::Dsh => "dsh",
        ToolId::Grok => "grok",
    };
    let desktop = if cfg!(windows) {
        locate_desktop(tool, home)
    } else {
        None
    };
    let is_cli = |p: &Path| {
        !desktop.as_ref().is_some_and(|app| {
            p.to_string_lossy()
                .eq_ignore_ascii_case(&app.to_string_lossy())
        })
    };
    find_binary(home, name).filter(|p| is_cli(p)).or_else(|| {
        desktop.as_ref()?;
        search_path(home)
            .into_iter()
            .flat_map(|dir| [dir.join(exe(name)), dir.join(format!("{name}.cmd"))])
            .find(|p| p.is_file() && is_cli(p))
    })
}

pub fn locate_desktop(tool: ToolId, home: &Path) -> Option<PathBuf> {
    let app = match tool {
        ToolId::Codex => "Codex",
        ToolId::Claude => "Claude",
        ToolId::Antigravity => "Antigravity",
        ToolId::Zcode => "ZCode",
        _ => return None,
    };
    let sandbox = std::env::var_os("CLOUDBORNE_HOME").is_some();
    let mut paths = vec![home.join(format!("Applications/{app}.app"))];
    if cfg!(windows) {
        let local = if sandbox {
            home.join("AppData/Local")
        } else {
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Local"))
        };
        paths.extend([
            local.join(format!("Programs/{app}/{app}.exe")),
            local.join(format!("{app}/{app}.exe")),
            local.join(format!("Microsoft/WindowsApps/{app}.exe")),
        ]);
        if tool == ToolId::Claude {
            paths.push(local.join("AnthropicClaude/Claude.exe"));
            paths.extend(children(&local.join("AnthropicClaude")).map(|d| d.join("Claude.exe")));
        }
        if !sandbox {
            paths.extend(
                std::env::var_os("ProgramFiles")
                    .map(|d| PathBuf::from(d).join(format!("{app}/{app}.exe"))),
            );
        }
    } else if !sandbox {
        if cfg!(target_os = "macos") {
            paths.push(format!("/Applications/{app}.app").into());
        } else {
            let name = format!("{}.desktop", app.to_lowercase());
            paths.extend([
                home.join(".local/share/applications").join(&name),
                Path::new("/usr/share/applications").join(name),
            ]);
        }
    }
    paths.into_iter().find(|p| p.exists()).or_else(|| {
        if !sandbox && tool == ToolId::Zcode {
            zcode_app(home)
        } else {
            None
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_node_layouts_have_no_unix_bin_suffix() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        let expected = [
            "NVM_SYMLINK",
            "NVM_HOME/v19",
            "APPDATA/nvm/v22",
            "APPDATA/fnm/node-versions/v23/installation",
            "LOCALAPPDATA/fnm/node-versions/v24/installation",
            "LOCALAPPDATA/fnm_multishells/123",
            "LOCALAPPDATA/pnpm",
            "LOCALAPPDATA/Volta/bin",
            "USERPROFILE/scoop/shims",
            "LOCALAPPDATA/Microsoft/WinGet/Links",
            "LOCALAPPDATA/agy/bin",
            "LOCALAPPDATA/Programs/claude",
            "LOCALAPPDATA/AnthropicClaude",
        ];
        for p in expected {
            std::fs::create_dir_all(h.join(p)).unwrap();
        }
        let paths = windows_bins(h, |key| Some(h.join(key)));
        for p in expected {
            assert!(paths.contains(&h.join(p)), "{p}");
        }
    }

    #[test]
    fn finds_binary_in_version_manager_dir() {
        let h = tempfile::tempdir().unwrap();
        let bin = h.path().join(".nvm/versions/node/v22.1.0/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(exe("cb-fake-tool")), "").unwrap();
        assert_eq!(
            find_binary(h.path(), "cb-fake-tool"),
            Some(bin.join(exe("cb-fake-tool")))
        );
    }

    #[test]
    fn missing_binary_is_none() {
        let h = tempfile::tempdir().unwrap();
        assert_eq!(find_binary(h.path(), "cb-definitely-not-installed"), None);
    }

    #[test]
    fn registry_value_parser_accepts_install_directory_and_quoted_icon() {
        let h = tempfile::tempdir().unwrap();
        let dir = h.path().join("zcode");
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("ZCode.exe");
        std::fs::write(&exe, "").unwrap();
        assert_eq!(
            existing_zcode_executable(dir.to_str().unwrap()),
            Some(exe.clone())
        );
        assert_eq!(
            existing_zcode_executable(&format!(r#""{}",0"#, exe.display())),
            Some(exe)
        );
        assert_eq!(
            existing_zcode_executable(r#""C:\missing\ZCode.exe",0"#),
            None
        );
    }
}
