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
    session: Option<&store::Session>,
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
                    "--setting-sources",
                    "user",
                    "--permission-mode",
                    "acceptEdits",
                    "--model",
                    &opts.model,
                ]);
            cmd.args(["--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
            if !opts.effort.trim().is_empty() {
                cmd.env("CLAUDE_CODE_EFFORT_LEVEL", opts.effort.trim());
            }
            if let Some(thread) = session.and_then(|s| s.thread_id.as_deref()).filter(|_| session.is_some_and(|s| s.saved_harness() == Some("claude"))) {
                cmd.args(["--resume", thread]);
            }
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
    let resume_claude = tool == ToolId::Claude && session.thread_id.is_some();
    let mut cmd = configure(tool, &bin, &home, &work, opts, prep, Some(session))?;
    let mut input = prompt(session, opts);
    if resume_claude {
        input = opts.prompt.clone();
    }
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
            let mut buf = [0u8; 8192];
            let mut line = Vec::new();
            loop {
                let n = stdout.read(&mut buf).await?;
                if n == 0 { break; }
                bytes.extend_from_slice(&buf[..n]);
                if bytes.len() > 1024 * 1024 { bytes.truncate(1024 * 1024); }
                if tool == ToolId::Claude {
                    line.extend_from_slice(&buf[..n]);
                    while let Some(pos) = line.iter().position(|b| *b == b'\n') {
                        let raw: Vec<u8> = line.drain(..=pos).collect();
                        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&raw) {
                            emit_claude_event(session, ch, &v, &prep.api_key)
                                .map_err(|e| std::io::Error::other(e.to_string()))?;
                        }
                    }
                } else {
                    let chunk = String::from_utf8_lossy(&buf[..n]).replace(&prep.api_key, "[redacted]");
                    emit_external_delta(session, ch, &chunk);
                }
            }
            Ok::<_, std::io::Error>(bytes)
        };
        let stderr_read = async {
            let mut tail = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 { break; }
                tail.extend_from_slice(&buf[..n]);
                if tail.len() > 16 * 1024 { tail.drain(..tail.len() - 16 * 1024); }
            }
            Ok::<_, std::io::Error>(tail)
        };
        let (status, _, bytes, stderr_tail) = tokio::try_join!(
            child.wait(),
            write,
            read,
            stderr_read
        )
        .map_err(|e| Error::io(&bin, e))?;
        group.0 = None;
        if !status.success() || bytes.is_empty() {
            let detail = String::from_utf8_lossy(&stderr_tail).replace(&prep.api_key, "[redacted]");
            return Err(Error::Other(if detail.trim().is_empty() {
                format!("{} CLI failed ({status})", tool.display_name())
            } else { detail.trim().to_owned() }));
        }
        if tool == ToolId::Claude {
            if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["type"] == "agent_message")) {
                item["status"] = "completed".into();
                let _ = ch.send(Event::Item { item: item.clone() });
            }
            return Ok(Outcome::Done);
        }
        let mut text = String::from_utf8_lossy(&bytes[..bytes.len().min(1024 * 1024)]).replace(&prep.api_key, "[redacted]");
        if bytes.len() > 1024 * 1024 {
            text.push_str("\n[truncated]");
        }
        if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["type"] == "agent_message")) {
            item["status"] = "completed".into();
            let _ = ch.send(Event::Item { item: item.clone() });
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            appserver::emit(session, ch, json!({"id":id,"type":"agent_message","text":text,"status":"completed"}));
        }
        Ok(Outcome::Done)
    };
    tokio::select! {
        biased;
        _=stop=>Ok(Outcome::Stopped),
        out=tokio::time::timeout(Duration::from_secs(1800),run)=>out.map_err(|_|Error::Other("CLI time limit reached".into()))?
    }
}

fn emit_external_delta(session: &mut store::Session, ch: &Channel<Event>, text: &str) {
    if text.is_empty() { return; }
    let id = session.turns.last().map(|t| t.items.iter().find(|i| i["type"] == "agent_message").and_then(|i| i["id"].as_str()).unwrap_or("")).unwrap_or("");
    let id = if id.is_empty() { uuid::Uuid::new_v4().to_string() } else { id.to_owned() };
    let current_len = session.turns.last().expect("turn").items.iter().find(|i| i["id"] == id).and_then(|i| i["text"].as_str()).map_or(0, str::len);
    let text = if current_len >= 1024 * 1024 { return } else { &text[..text.floor_char_boundary((1024 * 1024 - current_len).min(text.len()))] };
    if text.is_empty() { return; }
    let item = session.turns.last_mut().expect("turn").items.iter_mut().find(|i| i["id"] == id);
    if let Some(item) = item {
        item["text"] = format!("{}{}", item["text"].as_str().unwrap_or(""), text).into();
    } else {
        session.turns.last_mut().expect("turn").items.push(json!({"id":id,"type":"agent_message","text":text,"status":"in_progress"}));
    }
    let _ = ch.send(Event::Delta { id, item_type: "agent_message", field: "text", text: text.to_owned() });
    let _ = ch.send(Event::Activity { phase: "responding", tool: None, target: None, streamed_chars: session.turns.last().and_then(|t| t.items.iter().find(|i| i["type"] == "agent_message")).and_then(|i| i["text"].as_str()).map_or(0, |s| s.chars().count()) });
}

fn emit_claude_event(session: &mut store::Session, ch: &Channel<Event>, v: &serde_json::Value, api_key: &str) -> Result<()> {
    let kind = v["type"].as_str().unwrap_or("");
    if kind == "result" && (v["is_error"] == true || matches!(v["subtype"].as_str(), Some("error" | "failure"))) {
        return Err(Error::Other(super::protocol::scrub(v["result"].as_str().unwrap_or("Claude Code failed"))));
    }
    if kind == "system" {
        if let Some(id) = v["session_id"].as_str() { session.thread_id = Some(id.to_owned()); }
    }
    if kind == "result" {
        if let Some(cost) = v["total_cost_usd"].as_f64() {
            let usage = session.turns.last_mut().expect("turn").usage.get_or_insert_with(Default::default);
            usage.cost_usd = Some(cost);
            let _ = ch.send(Event::Usage { usage: usage.clone() });
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            let usage = session.turns.last_mut().expect("turn").usage.get_or_insert_with(Default::default);
            let input = u["input_tokens"].as_u64().unwrap_or(0);
            let cache_read = u["cache_read_input_tokens"].as_u64().unwrap_or(0);
            let cache_creation = u["cache_creation_input_tokens"].as_u64().unwrap_or(0);
            usage.input_tokens = usage.input_tokens.saturating_add(input).saturating_add(cache_read).saturating_add(cache_creation);
            usage.output_tokens = usage.output_tokens.saturating_add(u["output_tokens"].as_u64().unwrap_or(0));
            usage.cache_read_tokens = usage.cache_read_tokens.saturating_add(cache_read);
            usage.cache_creation_tokens = usage.cache_creation_tokens.saturating_add(cache_creation);
            usage.context_tokens = usage.input_tokens.saturating_add(usage.output_tokens);
            let _ = ch.send(Event::Usage { usage: usage.clone() });
        }
    }
    let event = v.get("event").unwrap_or(v);
    if kind == "stream_event" {
        if event["type"] == "content_block_start" && event["content_block"]["type"] == "tool_use" {
            let block = &event["content_block"];
            let id = block["id"].as_str().unwrap_or("");
            let name = block["name"].as_str().unwrap_or("");
            if !id.is_empty() {
                let item_type = match name { "exec" | "bash" | "command" => "command_execution", "edit_file" | "write_file" | "delete_file" | "move_file" => "file_change", "glob" | "grep" | "read_file" | "list_files" => "explore", "web_fetch" => "web_search", "todo_write" => "todo_list", _ if name.starts_with("mcp__") => "mcp_tool_call", _ => "command_execution" };
                appserver::emit(session, ch, json!({"id":id,"type":item_type,"tool":name,"command":if item_type == "command_execution" { name } else { "" },"status":"in_progress"}));
            }
        }
    }
    if kind == "user" {
        if let Some(content) = v["message"]["content"].as_array() {
            for result in content.iter().filter(|b| b["type"] == "tool_result") {
                let id = result["tool_use_id"].as_str().unwrap_or("");
                if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["id"] == id)) {
                    item["status"] = "completed".into();
                    item["aggregated_output"] = result["content"].clone();
                    if item["type"] == "command_execution" { item["exit_code"] = if result["is_error"] == true { (-1).into() } else { 0.into() }; }
                    let _ = ch.send(Event::Item { item: item.clone() });
                }
            }
        }
    }
    let d = event.get("delta").or_else(|| v.get("delta"));
    let text = d.and_then(|d| d["text"].as_str()).unwrap_or("");
    let thinking = d.and_then(|d| d["thinking"].as_str()).unwrap_or("");
    let partial = d.and_then(|d| d["partial_json"].as_str()).unwrap_or("");
    if !text.is_empty() { emit_external_delta(session, ch, &text.replace(api_key, "[redacted]")); }
    if !thinking.is_empty() {
        let id = uuid::Uuid::new_v4().to_string();
        appserver::append(session, ch, &id, "reasoning", "text", &thinking.replace(api_key, "[redacted]"));
        appserver::emit(session, ch, json!({"id":id,"type":"reasoning","text":thinking.replace(api_key, "[redacted]"),"status":"completed","duration_ms":1}));
    }
    if !partial.is_empty() {
        let id = uuid::Uuid::new_v4().to_string();
        appserver::append(session, ch, &id, "command_execution", "aggregated_output", &partial.replace(api_key, "[redacted]"));
    }
    if kind == "assistant" {
        if let Some(content) = v["message"]["content"].as_array() {
            let already = session.turns.last().and_then(|t| t.items.iter().find(|i| i["type"] == "agent_message")).and_then(|i| i["text"].as_str()).unwrap_or("");
            let full = content.iter().filter_map(|b| b["text"].as_str()).collect::<String>();
            if full.len() > already.len() { emit_external_delta(session, ch, &full[already.len()..].replace(api_key, "[redacted]")); }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_configs_and_arguments_never_contain_the_key() {
        let tmp = tempfile::tempdir().unwrap();
        let prep = Prepared {
            vendor: "deepseek".into(),
            network: Default::default(), http: reqwest::Client::new(),
            api_key: "dummy-session-value".into(),
            agent_pat: None,
            owner: store::Owner {
                account_id: 1,
                origin: "https://test.invalid".into(),
            },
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
                configure(tool, Path::new("test-cli"), &home, tmp.path(), &opts, &prep, None).unwrap();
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
