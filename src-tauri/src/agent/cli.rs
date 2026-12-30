//! Non-interactive drivers. Never invoke the global connector from a turn.
use super::{appserver, store, Event, Outcome, Prepared, SendOptions};
use crate::{
    error::{Error, Result},
    fsx,
    tools::{self, Connection, ToolId},
    workbench,
};
use serde_json::json;
use std::{path::Path, process::Stdio, time::Duration};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::oneshot,
};

fn configure(
    tool: ToolId,
    bin: &Path,
    home: &Path,
    work: &Path,
    opts: &SendOptions,
    prep: &Prepared,
) -> Result<Command> {
    std::fs::create_dir_all(home).map_err(|e| Error::io(home, e))?;
    let mut cmd = Command::new(bin);
    cmd.current_dir(work)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if let Ok(path) = std::env::join_paths(tools::detect::search_path(&tools::home_dir())) {
        cmd.env("PATH", path);
    }
    for name in [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_GEMINI_BASE_URL",
        "DEEPSEEK_API_KEY",
        "CLOUDBORNE_AGENT_PAT",
        "CLOUDBORNE_AGENT_KEY",
    ] {
        cmd.env_remove(name);
    }
    let origin = prep.owner.origin.trim_end_matches('/');
    let conn = Connection {
        origin: origin.into(),
        api_key: super::KEY_ENV.into(),
        models: vec![opts.model.clone()],
        platform: prep.vendor.clone(),
    };
    match tool {
        ToolId::Claude => {
            cmd.env("CLAUDE_CONFIG_DIR", home)
                .env("ANTHROPIC_BASE_URL", origin)
                .env("ANTHROPIC_AUTH_TOKEN", &prep.api_key)
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .args([
                    "--print",
                    "--no-session-persistence",
                    "--setting-sources",
                    "user",
                    "--permission-mode",
                    "acceptEdits",
                    "--model",
                    &opts.model,
                ]);
            fsx::write_private(
                &home.join(".claude.json"),
                r#"{"hasCompletedOnboarding":true}"#,
            )?;
        }
        ToolId::Antigravity => {
            cmd.env("HOME", home)
                .env("USERPROFILE", home)
                .env("GOOGLE_GEMINI_BASE_URL", origin)
                .env("GEMINI_API_KEY", &prep.api_key)
                .args([
                    "--no-server",
                    "--settings",
                    r#"{"modelProvider":"gemini"}"#,
                    "--model",
                    &opts.model,
                    "--mode",
                    "accept-edits",
                    "--print",
                ]);
            fsx::write_private(
                &tools::antigravity::settings_path(home),
                r#"{"modelProvider":"gemini"}"#,
            )?;
        }
        ToolId::Dsh => {
            let patch = home.join("headless.yml");
            fsx::write_private(&patch, &tools::dsh::session_patch(&conn, &opts.model))?;
            cmd.env("DSH_HOME", home)
                .env(tools::dsh::KEY_ENV, &prep.api_key)
                .args(["--profile", "headless", "--patch"])
                .arg(patch)
                .arg("-");
        }
        ToolId::Pi => {
            cmd.env("PI_CODING_AGENT_DIR", home)
                .env(super::KEY_ENV, &prep.api_key)
                .args([
                    "--print",
                    "--no-session",
                    "--provider",
                    "cloudborne",
                    "--model",
                    &opts.model,
                ]);
            let config = json!({"providers":{"cloudborne":tools::pi::provider(&conn)}});
            fsx::write_private(&home.join("models.json"), &config.to_string())?;
        }
        _ => return Err(Error::Other("Unsupported CLI".into())),
    }
    Ok(cmd)
}

fn prompt(session: &store::Session, opts: &SendOptions) -> String {
    let mut text = String::new();
    for turn in session.turns.iter().rev().skip(1).take(8).rev() {
        text.push_str(&format!("User: {}\n", turn.prompt));
        for item in turn.items.iter().filter(|i| i["type"] == "agent_message") {
            if let Some(message) = item["text"].as_str() {
                text.push_str(&format!("Assistant: {message}\n"));
            }
        }
    }
    if text.len() > 65536 {
        text.drain(..text.ceil_char_boundary(text.len() - 65536));
    }
    if !text.is_empty() {
        text.push_str("Current user request:\n");
    }
    text.push_str(&opts.prompt);
    text
}

pub(super) async fn drive(
    root: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    session: &mut store::Session,
    ch: &Channel<Event>,
    stop: oneshot::Receiver<()>,
) -> Result<Outcome> {
    let tool = super::harness(opts.harness.as_deref().unwrap_or(""))?
        .ok_or_else(|| Error::Other("Missing CLI".into()))?;
    let bin = tools::detect::locate_cli(tool, &tools::home_dir())
        .ok_or_else(|| Error::Other(format!("{} CLI not installed", tool.display_name())))?;
    let work = workbench::directory(opts.workdir.as_deref().unwrap_or(""))?;
    let home = super::codex_home(root, &prep.owner)
        .join("harnesses")
        .join(&opts.session)
        .join(opts.harness.as_ref().unwrap());
    let mut cmd = configure(tool, &bin, &home, &work, opts, prep)?;
    let mut input = prompt(session, opts);
    if !opts.images.is_empty() {
        let paths = super::save_images(&home.join("attachments"), &opts.images)?;
        for path in paths {
            input.push_str(&format!("\nAttached image: {}", path.display()));
        }
    }
    let run = async {
        let mut child = cmd.spawn().map_err(|e| Error::io(&bin, e))?;
        let mut group = workbench::ProcessGroup(child.id());
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let write = async {
            stdin.write_all(input.as_bytes()).await?;
            stdin.shutdown().await?;
            drop(stdin);
            Ok::<_, std::io::Error>(())
        };
        let read = async {
            let mut bytes = vec![];
            (&mut stdout)
                .take(1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .await?;
            tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await?;
            Ok::<_, std::io::Error>(bytes)
        };
        let mut discard=tokio::io::sink();
        let (status, _, bytes, _) = tokio::try_join!(
            child.wait(),
            write,
            read,
            tokio::io::copy(&mut stderr, &mut discard)
        )
        .map_err(|e| Error::io(&bin, e))?;
        group.0 = None;
        if !status.success() || bytes.is_empty() {
            return Err(Error::Other(format!(
                "{} CLI failed ({status})",
                tool.display_name()
            )));
        }
        let mut text = super::protocol::scrub(&String::from_utf8_lossy(&bytes));
        if !prep.api_key.is_empty() { text = text.replace(&prep.api_key, "[redacted]"); }
        if bytes.len() > 1024 * 1024 {
            text.push_str("\n[truncated]");
        }
        let id = uuid::Uuid::new_v4().to_string();
        appserver::emit_with_key(
            session,
            ch,
            json!({"id":id,"type":"agent_message","text":text,"status":"completed"}),
            &prep.api_key,
        );
        Ok(Outcome::Done)
    };
    tokio::select! {
        biased;
        _=stop=>Ok(Outcome::Stopped),
        out=tokio::time::timeout(Duration::from_secs(1800),run)=>out.map_err(|_|Error::Other("CLI time limit reached".into()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_configs_and_arguments_never_contain_the_key() {
        let tmp = tempfile::tempdir().unwrap();
        let prep = Prepared {
            vendor: "deepseek".into(),
            network: Default::default(),
            http: reqwest::Client::new(),
            api_key: "dummy-session-value".into(),
            owner: store::Owner {
                account_id: 1,
                origin: "https://test.invalid".into(),
            },
            agent_pat: None, gateway_session: None,
        };
        let opts: SendOptions =
            serde_json::from_value(json!({"prompt":"hi","session":"test","model":"deepseek-chat"}))
                .unwrap();
        for (tool, env) in [
            (ToolId::Claude, "ANTHROPIC_AUTH_TOKEN"),
            (ToolId::Pi, super::super::KEY_ENV),
            (ToolId::Dsh, tools::dsh::KEY_ENV),
            (ToolId::Antigravity, "GEMINI_API_KEY"),
        ] {
            let home = tmp.path().join(tool.display_name());
            let cmd =
                configure(tool, Path::new("test-cli"), &home, tmp.path(), &opts, &prep).unwrap();
            let cmd = cmd.as_std();
            assert_eq!(cmd.get_current_dir(), Some(tmp.path()));
            assert!(cmd
                .get_args()
                .all(|s| !s.to_string_lossy().contains(&prep.api_key)));
            assert!(cmd
                .get_envs()
                .any(|(k, v)| k == env && v.unwrap() == prep.api_key.as_str()));
            if tool == ToolId::Antigravity {
                assert!(cmd
                    .get_envs()
                    .any(|(k, v)| k == "GOOGLE_API_KEY" && v.is_none()));
            }
            for name in [
                "headless.yml",
                "models.json",
                ".claude.json",
                ".gemini/antigravity-cli/settings.json",
            ] {
                assert!(!fsx::read_or_empty(&home.join(name))
                    .unwrap()
                    .contains(&prep.api_key));
            }
        }
    }
}
