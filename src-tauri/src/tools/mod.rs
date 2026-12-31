//! One module per supported tool. Each knows where the tool keeps its config,
//! how to tell whether we are connected, and how to add or remove exactly the
//! part we own without disturbing anything else in the file.

pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod detect;
pub mod dsh;
pub mod grok;
mod managed;
mod pending;
pub use pending::Pending;
pub mod pi;
pub mod zcode;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::tr_fmt;

/// Error text for a group that offers no models to generate a config from.
pub fn no_models(tool: &str) -> String {
    tr_fmt!(
        "这个分组没有可用模型，无法为 {tool} 生成配置",
        "This group has no models, so no {tool} config can be generated"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolId {
    Codex,
    Claude,
    Antigravity,
    Zcode,
    Grok,
    Pi,
    Dsh,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConnectScope {
    #[default]
    All,
    Cli,
    Desktop,
}

impl ConnectScope {
    pub fn cli(self) -> bool {
        self != Self::Desktop
    }
    pub fn desktop(self) -> bool {
        self != Self::Cli
    }
}

impl ToolId {
    pub fn desktop(self) -> bool {
        matches!(
            self,
            Self::Claude | Self::Codex | Self::Antigravity | Self::Zcode
        )
    }

    pub const ALL: [ToolId; 7] = [
        ToolId::Codex,
        ToolId::Claude,
        ToolId::Antigravity,
        ToolId::Zcode,
        ToolId::Grok,
        ToolId::Pi,
        ToolId::Dsh,
    ];

    pub fn display_name(self) -> &'static str {
        match self {
            ToolId::Codex => "Codex",
            ToolId::Claude => "Claude Code",
            ToolId::Antigravity => "Antigravity",
            ToolId::Zcode => "ZCode",
            ToolId::Grok => "Grok Build",
            ToolId::Pi => "Pi",
            ToolId::Dsh => "DSH",
        }
    }

    /// Relay group platforms whose keys this tool can use, in preference order.
    pub fn platforms(self) -> &'static [&'static str] {
        match self {
            ToolId::Codex => &["openai"],
            ToolId::Claude => &["anthropic"],
            ToolId::Antigravity => &["antigravity", "gemini"],
            // Domestic models over the OpenAI-compatible endpoint.
            ToolId::Zcode => &["zhipu", "deepseek", "kimi", "minimax"],
            ToolId::Grok => &["grok"],
            // Pi speaks every protocol the relay does.
            ToolId::Pi => &[
                "openai",
                "anthropic",
                "grok",
                "zhipu",
                "deepseek",
                "kimi",
                "minimax",
            ],
            // DeepSeek's own harness; other domestic groups also speak Chat Completions.
            ToolId::Dsh => &["deepseek", "zhipu", "kimi", "minimax"],
        }
    }
}

/// What a tool needs to talk to the relay.
#[derive(Debug, Clone)]
pub struct Connection {
    /// Relay origin without a trailing slash, e.g. `https://api.cloudborne.cn`.
    pub origin: String,
    pub api_key: String,
    /// Model ids the key's group serves, as returned by `/v1/models`.
    pub models: Vec<String>,
    /// The key's group platform (`openai`, `anthropic`, …).
    pub platform: String,
}

impl Connection {
    pub fn v1(&self) -> String {
        let origin = self.origin.trim_end_matches('/');
        if origin.ends_with("/v1") || origin.ends_with("/v4") || origin.ends_with("/v1beta") {
            origin.to_owned()
        } else {
            format!("{origin}/v1")
        }
    }
}

/// Files a tool adapter reads and writes, rooted at a home directory so tests
/// can point everything at a temp dir.
/// `CLOUDBORNE_HOME` redirects every config read and write, for testing
/// against a sandbox instead of the real home directory.
pub fn home_dir() -> PathBuf {
    if let Some(h) = std::env::var_os("CLOUDBORNE_HOME") {
        return PathBuf::from(h);
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

pub fn surfaces(tool: ToolId, home: &Path) -> Result<(bool, bool)> {
    scoped_status(tool, home, ConnectScope::All)
}

pub fn scoped_status(tool: ToolId, home: &Path, scope: ConnectScope) -> Result<(bool, bool)> {
    Ok(match tool {
        ToolId::Codex => codex::scoped_status(home, scope)?,
        ToolId::Claude => (
            scope.cli() && claude::is_connected(home)?,
            scope.desktop() && claude::desktop_connected(home)?,
        ),
        ToolId::Antigravity => antigravity::scoped_status(home, scope)?,
        ToolId::Zcode => zcode::scoped_status(home, scope)?,
        ToolId::Grok => (grok::is_connected(home)?, false),
        ToolId::Pi => (pi::is_connected(home)?, false),
        ToolId::Dsh => (dsh::is_connected(home)?, false),
    })
}

/// Upgrade detection accepts v1. A newly written config must also have
/// all v2 fields and match the exact connection being probed.
pub fn verify_files(tool: ToolId, home: &Path, scope: ConnectScope, conn: &Connection) -> Result<()> {
    let (cli, desktop) = scoped_status(tool, home, scope)?;
    // Antigravity desktop is installed only after the relay probe succeeds.
    let desktop_required = scope.desktop() && tool.desktop() && tool != ToolId::Antigravity;
    let complete = match tool {
        ToolId::Codex => codex::verified(home, conn)?,
        ToolId::Claude if scope.cli() => claude::verified(home, conn)?,
        _ => true,
    };
    if (scope.cli() && !cli) || (desktop_required && !desktop) || !complete {
        return Err(crate::error::Error::Config("Tool configuration verification failed".into()));
    }
    Ok(())
}

pub fn is_connected(tool: ToolId, home: &Path) -> Result<bool> {
    surfaces(tool, home).map(|(a, b)| a || b)
}

pub fn connect(tool: ToolId, home: &Path, conn: &Connection) -> Result<Vec<PathBuf>> {
    apply(tool, home, ConnectScope::All, Some(conn))
}

pub fn disconnect(tool: ToolId, home: &Path) -> Result<Vec<PathBuf>> {
    apply(tool, home, ConnectScope::All, None)
}

pub fn conflicts(tool: ToolId) -> &'static [&'static str] {
    match tool {
        ToolId::Claude => &[
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
        ],
        ToolId::Codex => &["OPENAI_BASE_URL", "OPENAI_API_KEY"],
        ToolId::Antigravity => &["GOOGLE_API_KEY"],
        _ => &[],
    }
}

pub fn apply(
    tool: ToolId,
    home: &Path,
    scope: ConnectScope,
    conn: Option<&Connection>,
) -> Result<Vec<PathBuf>> {
    let _guard = crate::state::lock_config()?;
    let mut backups = apply_files(tool, home, scope, conn)?;
    let mut undo = managed::EnvironmentUndo::default();
    match apply_environment(tool, home, scope, conn, &mut undo) {
        Ok(paths) => backups.extend(paths),
        Err(error) => {
            undo.rollback()?;
            return Err(error);
        }
    }
    Ok(backups)
}

fn apply_files(
    tool: ToolId,
    home: &Path,
    scope: ConnectScope,
    conn: Option<&Connection>,
) -> Result<Vec<PathBuf>> {
    if scope == ConnectScope::Desktop && !tool.desktop() {
        return Err(crate::error::Error::Other("CLI only".into()));
    }
    let backups = match tool {
        ToolId::Codex => codex::apply(home, scope, conn)?,
        ToolId::Claude => {
            if scope.desktop() && conn.is_some() {
                for path in claude::desktop_paths(home) {
                    managed::read(&path)?;
                }
            }
            let mut b = vec![];
            if scope.cli() {
                b.extend(if let Some(c) = conn {
                    claude::connect(home, c)?
                } else {
                    claude::disconnect(home)?
                });
            }
            if scope.desktop() {
                b.extend(claude::desktop(home, conn)?);
            }
            b
        }
        ToolId::Antigravity => antigravity::files(home, scope, conn)?,
        ToolId::Zcode => zcode::apply(home, scope, conn)?,
        ToolId::Grok => {
            if let Some(c) = conn {
                grok::connect(home, c)?
            } else {
                grok::disconnect(home)?
            }
        }
        ToolId::Pi => {
            if let Some(c) = conn {
                pi::connect(home, c)?
            } else {
                pi::disconnect(home)?
            }
        }
        ToolId::Dsh => {
            if let Some(c) = conn {
                dsh::connect(home, c)?
            } else {
                dsh::disconnect(home)?
            }
        }
    };
    Ok(backups)
}

fn apply_environment(
    tool: ToolId,
    home: &Path,
    scope: ConnectScope,
    conn: Option<&Connection>,
    undo: &mut managed::EnvironmentUndo,
) -> Result<Vec<PathBuf>> {
    if tool == ToolId::Antigravity {
        return antigravity::environment(home, undo, scope, conn);
    }
    #[cfg(windows)]
    if matches!(tool, ToolId::Codex | ToolId::Claude)
        && (conn.is_some() || !is_connected(tool, home)?)
    {
        let vars: Vec<_> = conflicts(tool).iter().map(|k| (*k, None)).collect();
        managed::windows_env(home, &format!("{tool:?}.env"), undo, &vars, conn.is_some())?;
    }
    Ok(vec![])
}

#[cfg(test)]
pub(crate) fn test_conn() -> Connection {
    Connection {
        origin: "https://relay.example".into(),
        api_key: "sk-test-123".into(),
        models: vec!["model-a".into(), "model-b".into()],
        platform: "openai".into(),
    }
}

/// Protocol family inferred for ungrouped Omni catalog entries.
pub fn vendor(id: &str) -> &'static str {
    let lower = id.to_ascii_lowercase();
    let m = lower.rsplit('/').next().unwrap_or(&lower);
    if m.starts_with("deepseek") {
        "deepseek"
    } else if m.starts_with("claude") {
        "anthropic"
    } else if m.starts_with("gpt-") || m.starts_with("o3") || m.starts_with("o4") {
        "openai"
    } else if m.starts_with("grok") {
        "grok"
    } else if m.starts_with("gemini") {
        "gemini"
    } else if m.starts_with("glm") || m.starts_with("chatglm") {
        "zhipu"
    } else if m.starts_with("kimi") || m.starts_with("moonshot") {
        "kimi"
    } else if m.starts_with("qwen") || m.starts_with("qwq") {
        "qwen"
    } else if m.starts_with("minimax") {
        "minimax"
    } else if m.starts_with("mimo") {
        "mimo"
    } else if m.starts_with("hunyuan") || m.starts_with("hy3") || m.starts_with("hy4") {
        "hunyuan"
    } else {
        ""
    }
}

pub fn chat_model(id: &str) -> bool {
    let id = id.to_ascii_lowercase();
    ![
        "image",
        "audio",
        "tts",
        "realtime",
        "embed",
        "whisper",
        "video",
        "moderation",
        "transcribe",
        "dall-e",
        "sora",
        "imagine",
        "veo-",
    ]
    .iter()
    .any(|x| id.contains(x))
}

#[cfg(test)]
mod scope_tests {
    use super::*;
    #[test]
    fn vendor_uses_the_case_insensitive_model_name_after_the_last_slash() {
        for (id, expected) in [
            ("DeepSeek-V4", "deepseek"), ("Claude-Opus", "anthropic"),
            ("GPT-6", "openai"), ("O3", "openai"), ("O4-mini", "openai"),
            ("Gemini-Helium", "gemini"), ("Grok-4", "grok"),
            ("GLM-5", "zhipu"), ("ChatGLM", "zhipu"),
            ("Kimi-K3", "kimi"), ("Moonshot-v1", "kimi"),
            ("Qwen3.8-Max", "qwen"), ("QwQ-32B", "qwen"),
            ("MiniMax-M4", "minimax"), ("MiMo-v2.6", "mimo"),
            ("Hunyuan", "hunyuan"), ("HY3", "hunyuan"), ("Hy4", "hunyuan"),
            ("unknown", ""),
        ] {
            assert_eq!(vendor(&format!("cloud/gemini/{id}")), expected, "{id}");
        }
    }

    #[test]
    fn all_scope_preflights_other_surface_and_missing_credentials_invalidate_status() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        let [mode, _, _, _] = claude::desktop_paths(h);
        crate::fsx::write_atomic(&mode, "{bad").unwrap();
        assert!(connect(ToolId::Claude, h, &test_conn()).is_err());
        assert!(!claude::settings_path(h).exists());
        connect(ToolId::Pi, h, &test_conn()).unwrap();
        crate::fsx::write_atomic(&pi::models_path(h), r#"{"providers":{"cloudborne":{}}}"#)
            .unwrap();
        assert!(!is_connected(ToolId::Pi, h).unwrap());
        connect(ToolId::Dsh, h, &test_conn()).unwrap();
        crate::fsx::write_atomic(&dsh::env_path(h), "").unwrap();
        assert!(!is_connected(ToolId::Dsh, h).unwrap());
    }

    #[test]
    fn v1_cli_configs_can_disconnect_or_upgrade_but_cannot_pass_v2_verification() {
        use crate::{fsx, state};
        use serde_json::json;
        for tool in [ToolId::Claude, ToolId::Codex] {
            for upgrade in [false, true] {
                let tmp = tempfile::tempdir().unwrap();
                let h = tmp.path();
                let mut c = test_conn();
                c.models = vec!["gpt-5.4".into()];
                if tool == ToolId::Claude {
                    let settings = json!({"env":{"ANTHROPIC_AUTH_TOKEN":c.api_key,"ANTHROPIC_BASE_URL":c.origin}});
                    fsx::write_atomic(&claude::settings_path(h), &settings.to_string()).unwrap();
                    assert!(!is_connected(tool, h).unwrap());
                    let mut st = state::State::default();
                    st.previous.insert("claude".into(), serde_json::from_value(json!({
                        "ANTHROPIC_AUTH_TOKEN":null,"ANTHROPIC_BASE_URL":null,"ANTHROPIC_API_KEY":null
                    })).unwrap());
                    state::save(h, &st).unwrap();
                } else {
                    let raw = "model_provider = 'cloudborne'\n# >>> cloudborne-desktop\n[model_providers.cloudborne]\n# <<< cloudborne-desktop\n";
                    fsx::write_atomic(&codex::config_path(h), raw).unwrap();
                }
                assert_eq!(surfaces(tool, h).unwrap(), (true, false));
                assert!(verify_files(tool, h, ConnectScope::Cli, &c).is_err());
                if upgrade {
                    apply(tool, h, ConnectScope::Cli, Some(&c)).unwrap();
                    verify_files(tool, h, ConnectScope::Cli, &c).unwrap();
                    let mut wrong = c.clone();
                    wrong.api_key = "other".into();
                    assert!(verify_files(tool, h, ConnectScope::Cli, &wrong).is_err());
                }
                apply(tool, h, ConnectScope::Cli, None).unwrap();
                assert_eq!(surfaces(tool, h).unwrap(), (false, false));
                assert!(state::load(h).unwrap().previous.is_empty());
            }
        }
    }

    #[test]
    fn zcode_scope_is_independent_and_defaults_to_all() {
        let tmp = tempfile::tempdir().unwrap();
        let h = tmp.path();
        apply(ToolId::Zcode, h, ConnectScope::Cli, Some(&test_conn())).unwrap();
        assert_eq!(surfaces(ToolId::Zcode, h).unwrap(), (true, false));
        apply(
            ToolId::Zcode,
            h,
            ConnectScope::default(),
            Some(&test_conn()),
        )
        .unwrap();
        assert_eq!(surfaces(ToolId::Zcode, h).unwrap(), (true, true));
        apply(ToolId::Zcode, h, ConnectScope::Cli, None).unwrap();
        assert_eq!(surfaces(ToolId::Zcode, h).unwrap(), (false, true));
    }
}
