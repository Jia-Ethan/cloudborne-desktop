//! Non-interactive drivers. Never invoke the global connector from a turn.
use super::{appserver, store, Event, Outcome, Prepared, SendOptions};
use crate::{
    error::{Error, Result},
    fsx,
    tools::{self, Connection, ToolId},
    workbench,
};
use serde_json::json;
use std::{collections::HashMap, path::Path, process::Stdio, time::{Duration, Instant}};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::oneshot,
};

#[derive(Debug, Default)]
struct PendingClaudeTool {
    id: String,
    name: String,
    args_json: String,
}

struct ClaudeStreamState {
    reasoning_id: Option<String>,
    reasoning_started: Option<Instant>,
    stream_started: Instant,
    text_id: Option<String>,
    message_streamed_text: bool,
    tool_blocks: HashMap<u64, PendingClaudeTool>,
    emitted_tool_ids: std::collections::HashSet<String>,
    latest_round_context: Option<u64>,
    agent_message_emitted: bool,
    failure: Option<String>,
    streams: appserver::DeltaStreams,
}

impl ClaudeStreamState {
    fn new() -> Self {
        Self {
            reasoning_id: None,
            reasoning_started: None,
            stream_started: Instant::now(),
            text_id: None,
            message_streamed_text: false,
            tool_blocks: HashMap::new(),
            emitted_tool_ids: std::collections::HashSet::new(),
            latest_round_context: None,
            agent_message_emitted: false,
            failure: None,
            streams: appserver::DeltaStreams::default(),
        }
    }

    fn finish_text(&mut self, session: &mut store::Session, ch: &Channel<Event>) {
        let Some(id) = self.text_id.take() else { return };
        self.streams.finish(session, ch);
        if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["id"] == id)) {
            if item["status"] == "in_progress" {
                item["status"] = "completed".into();
                let _ = ch.send(Event::Item { item: item.clone() });
            }
        }
    }

    fn text_delta(&mut self, session: &mut store::Session, ch: &Channel<Event>, text: &str, api_key: &str) {
        if text.is_empty() { return; }
        let id = self.text_id.get_or_insert_with(|| uuid::Uuid::new_v4().to_string()).clone();
        self.streams.append(session, ch, &id, "agent_message", text, api_key);
        self.message_streamed_text = true;
        self.agent_message_emitted = true;
        let streamed_chars = session.turns.last()
            .and_then(|t| t.items.iter().find(|i| i["id"] == id))
            .and_then(|i| i["text"].as_str())
            .map_or(0, |s| s.chars().count());
        let _ = ch.send(Event::Activity { phase: "responding", tool: None, target: None, streamed_chars });
    }

    fn finish_reasoning(&mut self, session: &mut store::Session, ch: &Channel<Event>) {
        let Some(id) = self.reasoning_id.take() else { return };
        self.streams.finish(session, ch);
        let duration_ms = self.reasoning_started.take().map(|start| start.elapsed().as_millis().max(1) as u64).unwrap_or_else(|| self.stream_started.elapsed().as_millis().max(1) as u64);
        if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["id"] == id)) {
            item["status"] = "completed".into();
            item["duration_ms"] = duration_ms.into();
            let _ = ch.send(Event::Item { item: item.clone() });
        }
    }

    fn reasoning_delta(&mut self, session: &mut store::Session, ch: &Channel<Event>, text: &str, api_key: &str) {
        if text.is_empty() { return; }
        if self.reasoning_id.is_none() {
            self.reasoning_id = Some(uuid::Uuid::new_v4().to_string());
            self.reasoning_started = Some(Instant::now());
        }
        let id = self.reasoning_id.as_ref().unwrap().clone();
        self.streams.append(session, ch, &id, "reasoning", text, api_key);
    }

    fn emit_tool(&mut self, session: &mut store::Session, ch: &Channel<Event>, tool: PendingClaudeTool, api_key: &str) {
        if tool.id.is_empty() || self.emitted_tool_ids.contains(&tool.id) { return; }
        let input = serde_json::from_str::<serde_json::Value>(&tool.args_json).unwrap_or_else(|_| json!({}));
        let name = tool.name.as_str();
        let item = match name {
            "Bash" | "bash" | "exec" | "command" => json!({"id":tool.id,"type":"command_execution","command":input["command"].as_str().unwrap_or(""),"aggregated_output":"","exit_code":null,"status":"in_progress"}),
            "Edit" | "MultiEdit" | "Write" | "NotebookEdit" | "edit_file" | "write_file" => json!({"id":tool.id,"type":"file_change","changes":[{"path":input["file_path"].as_str().or_else(|| input["path"].as_str()).unwrap_or(""),"kind":if matches!(name, "Write" | "write_file") {"add"} else {"update"}}],"status":"in_progress"}),
            "Read" | "Glob" | "Grep" | "LS" | "read_file" | "glob" | "grep" | "list_files" => {
                let kind = match name { "Glob" | "glob" => "glob", "Grep" | "grep" => "grep", "LS" | "list_files" => "list", _ => "read" };
                json!({"id":tool.id,"type":"explore","kind":kind,"target":input["file_path"].as_str().or_else(|| input["pattern"].as_str()).or_else(|| input["path"].as_str()).unwrap_or("."),"status":"in_progress"})
            }
            "WebSearch" | "WebFetch" | "web_fetch" => json!({"id":tool.id,"type":"web_search","query":input["query"].as_str().or_else(|| input["url"].as_str()).unwrap_or("")}),
            "TodoWrite" | "todo_write" => {
                let items = input["items"].as_array().or_else(|| input["todos"].as_array()).into_iter().flatten().map(|v| json!({"text":v["text"].as_str().unwrap_or(""),"completed":v["completed"].as_bool().unwrap_or(false)})).collect::<Vec<_>>();
                json!({"id":tool.id,"type":"todo_list","items":items,"status":"in_progress"})
            }
            _ => {
                let server = name.strip_prefix("mcp__").and_then(|v| v.split_once("__").map(|(s, _)| s)).unwrap_or("claude");
                json!({"id":tool.id,"type":"mcp_tool_call","server":server,"tool":name,"status":"in_progress"})
            }
        };
        self.emitted_tool_ids.insert(tool.id);
        appserver::emit_with_key(session, ch, item, api_key);
    }

    fn tool_stop(&mut self, session: &mut store::Session, ch: &Channel<Event>, index: u64, api_key: &str) {
        if let Some(tool) = self.tool_blocks.remove(&index) { self.emit_tool(session, ch, tool, api_key); }
    }

    fn process(&mut self, root: &Path, session: &mut store::Session, ch: &Channel<Event>, v: &serde_json::Value, api_key: &str) -> Result<()> {
        let kind = v["type"].as_str().unwrap_or("");
        if v["parent_tool_use_id"].is_string() { return Ok(()); }
        match kind {
            "system" => {
                if let Some(id) = v["session_id"].as_str() { session.thread_id = Some(id.into()); store::save_if_present(root, session)?; }
            }
            "stream_event" => {
                let event = v.get("event").unwrap_or(v);
                let event_type = event["type"].as_str().unwrap_or("");
                match event_type {
                    "message_start" => {
                        self.finish_text(session, ch);
                        self.message_streamed_text = false;
                        if let Some(u) = event["message"].get("usage") { self.update_usage(session, ch, u, true, None); }
                    }
                    "message_delta" => {
                        if let Some(u) = v.get("usage").or_else(|| event.get("usage")) { self.update_usage(session, ch, u, true, None); }
                    }
                    "content_block_start" => {
                        let index = event["index"].as_u64().unwrap_or(0);
                        let block_type = event["content_block"]["type"].as_str().unwrap_or("");
                        if block_type == "thinking" {
                            self.finish_text(session, ch);
                            self.reasoning_id = Some(uuid::Uuid::new_v4().to_string());
                            self.reasoning_started = Some(Instant::now());
                            if let Some(initial) = event["content_block"]["thinking"].as_str().filter(|s| !s.is_empty()) {
                                self.reasoning_delta(session, ch, initial, api_key);
                            }
                        } else if block_type == "text" {
                            self.finish_reasoning(session, ch);
                            self.finish_text(session, ch);
                            self.text_id = Some(uuid::Uuid::new_v4().to_string());
                            if let Some(initial) = event["content_block"]["text"].as_str().filter(|s| !s.is_empty()) {
                                self.text_delta(session, ch, initial, api_key);
                            }
                        } else if block_type == "tool_use" {
                            self.finish_reasoning(session, ch);
                            self.finish_text(session, ch);
                            let initial = if event["content_block"]["input"].as_object().is_some_and(|o| o.is_empty()) || event["content_block"]["input"].is_null() { String::new() } else { event["content_block"]["input"].to_string() };
                            self.tool_blocks.insert(index, PendingClaudeTool { id:event["content_block"]["id"].as_str().unwrap_or("").into(), name:event["content_block"]["name"].as_str().unwrap_or("").into(), args_json:initial });
                        }
                    }
                    "content_block_delta" => match event["delta"]["type"].as_str().unwrap_or("") {
                        "thinking_delta" => self.reasoning_delta(session, ch, event["delta"]["thinking"].as_str().unwrap_or(""), api_key),
                        "text_delta" => {
                            self.finish_reasoning(session, ch);
                            self.text_delta(session, ch, event["delta"]["text"].as_str().unwrap_or(""), api_key);
                        }
                        "input_json_delta" => { if let Some(tool) = self.tool_blocks.get_mut(&event["index"].as_u64().unwrap_or(0)) { tool.args_json.push_str(event["delta"]["partial_json"].as_str().unwrap_or("")); let _ = ch.send(Event::Activity { phase:"thinking", tool:Some(tool.name.clone()), target:None, streamed_chars:tool.args_json.chars().count() }); } }
                        _ => ()
                    },
                    "content_block_stop" => {
                        let index = event["index"].as_u64().unwrap_or(0);
                        self.finish_reasoning(session, ch);
                        self.finish_text(session, ch);
                        self.tool_stop(session, ch, index, api_key);
                    }
                    _ => ()
                }
            }
            "assistant" => {
                if let Some(content) = v["message"]["content"].as_array() {
                    if !self.message_streamed_text {
                        let full = content.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<String>();
                        if !full.is_empty() {
                            self.text_delta(session, ch, &full, api_key);
                            self.finish_text(session, ch);
                        }
                    }
                    for block in content.iter().filter(|b| b["type"] == "tool_use") {
                        self.emit_tool(session, ch, PendingClaudeTool {
                            id: block["id"].as_str().unwrap_or("").into(),
                            name: block["name"].as_str().unwrap_or("").into(),
                            args_json: block["input"].to_string(),
                        }, api_key);
                    }
                }
                self.message_streamed_text = false;
            }
            "user" => {
                if let Some(content) = v["message"]["content"].as_array() { for result in content.iter().filter(|b| b["type"] == "tool_result") { let id = result["tool_use_id"].as_str().unwrap_or(""); let output = tool_result_text(&result["content"], api_key); if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["id"] == id)) { item["status"] = if result["is_error"] == true { "failed" } else { "completed" }.into(); if item["type"] == "command_execution" { item["aggregated_output"] = output.into(); item["exit_code"] = if result["is_error"] == true { 1.into() } else { 0.into() }; } else { item["output"] = output.into(); } let _ = ch.send(Event::Item { item:item.clone() }); } } }
            }
            "result" => {
                if let Some(id) = v["session_id"].as_str() { session.thread_id = Some(id.into()); store::save_if_present(root, session)?; }
                if let Some(u) = v.get("usage") { self.update_usage(session, ch, u, true, self.latest_round_context); }
                if let Some(cost) = v["total_cost_usd"].as_f64() { let usage = session.turns.last_mut().expect("turn").usage.get_or_insert_with(Default::default); usage.cost_usd = Some(cost); let _ = ch.send(Event::Usage { usage:usage.clone() }); }
                if !self.agent_message_emitted { if let Some(text) = v["result"].as_str().filter(|s| !s.is_empty()) { emit_external_delta(session, ch, &super::protocol::scrub_with_key(text, api_key)); self.agent_message_emitted = true; } }
                if v["is_error"] == true { let err = super::protocol::scrub_with_key(v["result"].as_str().unwrap_or("Claude Code failed"), api_key); self.failure = Some(err); }
            }
            _ => ()
        }
        Ok(())
    }

    fn update_usage(&mut self, session: &mut store::Session, ch: &Channel<Event>, u: &serde_json::Value, anthropic: bool, context: Option<u64>) {
        let old = session.turns.last().and_then(|t| t.usage.clone()).unwrap_or_default();
        let input_present = u.get("input_tokens").is_some();
        let output_present = u.get("output_tokens").is_some();
        let cache_read_present = u.get("cache_read_input_tokens").is_some();
        let cache_creation_present = u.get("cache_creation_input_tokens").is_some();
        let cache_read = if cache_read_present { u["cache_read_input_tokens"].as_u64().unwrap_or(0) } else { old.cache_read_tokens };
        let cache_creation = if cache_creation_present { u["cache_creation_input_tokens"].as_u64().unwrap_or(0) } else { old.cache_creation_tokens };
        let total_input = if input_present || cache_read_present || cache_creation_present {
            let base_input = if input_present {
                u["input_tokens"].as_u64().unwrap_or(0)
            } else {
                old.input_tokens.saturating_sub(old.cache_read_tokens).saturating_sub(old.cache_creation_tokens)
            };
            if anthropic { base_input.saturating_add(cache_read).saturating_add(cache_creation) } else { base_input }
        } else {
            old.input_tokens
        };
        let output = if output_present { u["output_tokens"].as_u64().unwrap_or(0) } else { old.output_tokens };
        let round_context = context.unwrap_or_else(|| total_input.saturating_add(output));
        if context.is_none() { self.latest_round_context = Some(round_context); }
        let usage = session.turns.last_mut().expect("turn").usage.get_or_insert_with(Default::default);
        usage.input_tokens = total_input;
        usage.output_tokens = output;
        usage.cache_read_tokens = cache_read;
        usage.cache_creation_tokens = cache_creation;
        usage.context_tokens = round_context;
        let _ = ch.send(Event::Usage { usage:usage.clone() });
    }

    fn finish(&mut self, session: &mut store::Session, ch: &Channel<Event>, api_key: &str) { self.finish_reasoning(session, ch); self.finish_text(session, ch); self.streams.finish(session, ch); for (_, tool) in std::mem::take(&mut self.tool_blocks) { self.emit_tool(session, ch, tool, api_key); } for item in session.turns.last_mut().expect("turn").items.iter_mut().filter(|i| i["status"] == "in_progress" && i["type"] == "agent_message") { item["status"] = "completed".into(); let _ = ch.send(Event::Item { item:item.clone() }); } }
}

fn tool_result_text(content: &serde_json::Value, api_key: &str) -> String {
    let text = if let Some(s) = content.as_str() { s.to_owned() } else { content.as_array().into_iter().flatten().filter_map(|v| v["text"].as_str()).collect::<Vec<_>>().join("") };
    super::protocol::scrub_with_key(&text, api_key).chars().take(workbench::OUTPUT_LIMIT).collect()
}

fn decode_utf8_chunk(carry: &mut Vec<u8>, bytes: &[u8]) -> String {
    carry.extend_from_slice(bytes); let valid = match std::str::from_utf8(carry) { Ok(_) => carry.len(), Err(e) => e.valid_up_to() }; let text = String::from_utf8_lossy(&carry[..valid]).to_string(); carry.drain(..valid); text
}

fn has_symlink_in_path(path: &Path, root: &Path) -> bool {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if std::fs::symlink_metadata(candidate).is_ok_and(|m| m.file_type().is_symlink()) { return true; }
        if candidate == root { break; }
        current = candidate.parent();
    }
    false
}

fn safe_local_file_under(path: &Path, root: &Path) -> bool {
    !has_symlink_in_path(path, root)
        && std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file() && m.len() <= MAX_LOCAL_CONFIG_BYTES)
}

fn copy_file_if_present(source: &Path, source_root: &Path, destination: &Path) -> Result<bool> {
    if !safe_local_file_under(source, source_root) { return Ok(false); }
    let text = std::fs::read_to_string(source).map_err(|e| Error::io(source, e))?;
    fsx::write_private(destination, &text)?;
    Ok(true)
}

fn copy_whitelisted(source_root: &Path, tree_root: &Path, destination_root: &Path, files: &[&str]) -> Result<()> {
    for relative in files {
        let source = source_root.join(relative);
        let destination = destination_root.join(relative);
        let _ = copy_file_if_present(&source, tree_root, &destination)?;
    }
    Ok(())
}

const MAX_LOCAL_CONFIG_BYTES: u64 = 256 * 1024;
fn copy_json_without_cloudborne(source: &Path, source_root: &Path, destination: &Path, remove_provider: bool, origins: &[&str]) -> Result<()> {
    if !safe_local_file_under(source, source_root) { return Ok(()); }
    let raw = fsx::read_or_empty(source)?;
    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    if remove_provider {
        if let Some(provider) = value.get_mut("provider").and_then(|v| v.as_object_mut()) { provider.remove("cloudborne"); }
        if let Some(env) = value.get_mut("env").and_then(|v| v.as_object_mut()) {
            for key in ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] { env.remove(key); }
        }
        fn scrub(value: &mut serde_json::Value, origins: &[&str]) {
            match value {
                serde_json::Value::Array(items) => items.iter_mut().for_each(|item| scrub(item, origins)),
                serde_json::Value::Object(object) => {
                    let keys: Vec<String> = object.iter().filter_map(|(key, value)| {
                        let lower = key.to_ascii_lowercase();
                        let injected_env = lower.ends_with("_api_key") || lower.ends_with("_auth_token") || lower.ends_with("_base_url") || lower.starts_with("cloudborne_");
                        let is_origin = value.as_str().is_some_and(|s| {
                            let value = s.trim_end_matches('/');
                            origins.iter().any(|origin| {
                                let origin = origin.trim_end_matches('/');
                                value == origin || value.strip_prefix(origin).is_some_and(|rest| rest.starts_with('/'))
                            })
                        });
                        let cloudborne_env_ref = value.as_str().is_some_and(|s| s.to_ascii_uppercase().contains("{ENV:CLOUDBORNE_"));
                        (key == "cloudborne" || injected_env || is_origin || cloudborne_env_ref || value.as_str().is_some_and(|s| s.contains("cb_dt_"))).then(|| key.clone())
                    }).collect();
                    for key in keys { object.remove(&key); }
                    object.values_mut().for_each(|item| scrub(item, origins));
                }
                _ => {}
            }
        }
        scrub(&mut value, &origins);
    }
    fsx::write_private(destination, &fsx::render_json_like(&value, &raw))
}

fn copy_local_grok(user_home: &Path, home: &Path) -> Result<()> {
    let source = tools::grok::config_path(user_home);
    if safe_local_file_under(&source, user_home) {
        let raw = fsx::read_or_empty(&source)?;
        let stripped = fsx::strip_block(&raw)?;
        let mut doc = fsx::parse_toml(&stripped, "~/.grok/config.toml")?;
        if doc.get("models").and_then(|v| v.get("default")).and_then(|v| v.as_str()).is_some_and(|v| v.starts_with("cloudborne/")) {
            if let Some(models) = doc.get_mut("models").and_then(toml_edit::Item::as_table_like_mut) { models.remove("default"); }
        }
        fsx::write_private(&tools::grok::config_path(home), &doc.to_string())?;
    }
    let _ = copy_file_if_present(&user_home.join(".grok/auth.json"), user_home, &home.join(".grok/auth.json"))?;
    Ok(())
}

fn copy_local_whitelist(user_home: &Path, home: &Path, harness: &str) -> Result<()> {
    let (source, destination, files): (std::path::PathBuf, std::path::PathBuf, &[&str]) = match harness {
        "qwen" => (user_home.join(".qwen"), home.to_path_buf(), &["settings.json", "oauth_creds.json", "credentials.json"]),
        "kimi" => (user_home.join(".kimi"), home.to_path_buf(), &["config.toml", "kimi.json", "credentials.json"]),
        "zcode" => (user_home.join(".zcode"), home.join(".zcode"), &["cli/config.json", "v2/config.json", "auth.json"]),
        "antigravity" => (user_home.join(".gemini"), home.join(".gemini"), &["google_accounts.json", "oauth_creds.json", "antigravity-cli/settings.json"]),
        _ => return Ok(()),
    };
    copy_whitelisted(&source, user_home, &destination, files)
}

fn copy_local_claude(user_home: &Path, home: &Path, origins: &[&str]) -> Result<()> {
    let _ = copy_file_if_present(&user_home.join(".claude/.credentials.json"), user_home, &home.join(".credentials.json"))?;
    let claude_json = user_home.join(".claude.json");
    let raw = if safe_local_file_under(&claude_json, user_home) {
        fsx::read_or_empty(&claude_json)?
    } else {
        String::new()
    };
    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    value["hasCompletedOnboarding"] = json!(true);
    fsx::write_private(&home.join(".claude.json"), &fsx::render_json_like(&value, &raw))?;
    copy_json_without_cloudborne(&tools::claude::settings_path(user_home), user_home, &home.join("settings.json"), true, origins)
}

fn copy_local_codex(user_home: &Path, home: &Path, work: &Path) -> Result<()> {
    let auth_src = tools::codex::auth_path(user_home);
    let source = tools::codex::config_path(user_home);
    if has_symlink_in_path(&auth_src, user_home) || has_symlink_in_path(&source, user_home) {
        return Err(Error::Config("Refusing symlinked local Codex config".into()));
    }
    let _ = copy_file_if_present(&auth_src, user_home, &home.join("auth.json"))?;
    let raw = if safe_local_file_under(&source, user_home) { fsx::read_or_empty(&source)? } else { String::new() };
    let stripped = fsx::strip_block(&raw)?;
    let mut doc = if stripped.trim().is_empty() { toml_edit::DocumentMut::new() } else { fsx::parse_toml(&stripped, "~/.codex/config.toml")? };
    doc.remove("model_provider");
    if let Some(providers) = doc.get_mut("model_providers").and_then(toml_edit::Item::as_table_like_mut) {
        providers.remove("cloudborne");
        if providers.is_empty() { doc.remove("model_providers"); }
    }
    let projects = doc["projects"].or_insert(toml_edit::table());
    let projects = projects.as_table_like_mut().ok_or_else(|| Error::Config("Codex projects must be a table".into()))?;
    let work_key = work.to_string_lossy().to_string();
    if projects.get(&work_key).is_none() {
        projects.insert(&work_key, toml_edit::table());
    }
    projects.get_mut(&work_key).and_then(toml_edit::Item::as_table_like_mut)
        .ok_or_else(|| Error::Config("Codex project must be a table".into()))?
        .insert("trust_level", toml_edit::value("untrusted"));
    fsx::write_private(&home.join("config.toml"), &doc.to_string())
}

fn configure(
    root: &Path,
    tool: ToolId,
    bin: &Path,
    home: &Path,
    work: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    session: Option<&store::Session>,
) -> Result<Command> {
    configure_with_input(root, tool, bin, home, work, opts, prep, session, &opts.prompt)
}

fn configure_with_input(
    root: &Path,
    tool: ToolId,
    bin: &Path,
    home: &Path,
    work: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    session: Option<&store::Session>,
    input: &str,
) -> Result<Command> {
    std::fs::create_dir_all(home).map_err(|e| Error::io(home, e))?;
    let input = super::protocol::scrub_with_key(input, &prep.api_key);
    let mut cmd = Command::new(bin);
    cmd.current_dir(work).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(unix)] cmd.process_group(0);
    #[cfg(windows)] cmd.creation_flags(0x08000000);
    if let Ok(path) = std::env::join_paths(tools::detect::search_path(&tools::home_dir())) { cmd.env("PATH", path); }
    for name in ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "DEEPSEEK_API_KEY", "CLOUDBORNE_AGENT_PAT", "CLOUDBORNE_AGENT_KEY"] { cmd.env_remove(name); }
    for (name, _) in std::env::vars() {
        if name.ends_with("_API_KEY") || name.ends_with("_AUTH_TOKEN") || name.ends_with("_BASE_URL") || name.starts_with("CLOUDBORNE_") {
            cmd.env_remove(name);
        }
    }
    let local = prep.credential.kind == "local";
    let origin = if prep.inference_origin.trim().is_empty() { prep.owner.origin.as_str() } else { prep.inference_origin.as_str() };
    let origins = [prep.owner.origin.as_str(), crate::station::GLOBAL, crate::station::CN];
    let base = super::api_v1_base(origin);
    let user_home = if cfg!(test) { root.to_path_buf() } else { tools::home_dir() };
    let harness = opts.harness.as_deref().unwrap_or("");

    if local {
        match harness {
            "claude" => {
                copy_local_claude(&user_home, home, &origins)?;
                cmd.env("CLAUDE_CONFIG_DIR", home).args(["--print", "--setting-sources", "user", "--permission-mode", opts.mode().claude(), "--model", &opts.model, "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
                if let Some(thread) = session.and_then(|s| s.thread_id.as_deref()).filter(|_| session.is_some_and(|s| s.saved_harness() == Some("claude"))) { cmd.args(["--resume", thread]); }
                if !opts.effort.trim().is_empty() { let effort = match opts.effort.trim() { "minimal"|"low"=>"low", "medium"=>"medium", "high"=>"high", "xhigh"|"max"|"ultra"=>"max", _=>"medium" }; cmd.env("CLAUDE_CODE_EFFORT_LEVEL", effort); }
                if let Ok(snapshot) = super::memory::Memory::new(root, &prep.owner, super::memory::project(root, Some(&work.to_string_lossy())).ok().flatten().as_deref(), &prep.api_key).snapshot() { let block = super::instructions::format_memory_block(&snapshot, 6 * 1024); if !block.is_empty() { cmd.args(["--append-system-prompt", &block]); } }
            }
            "codex" => {
                copy_local_codex(&user_home, home, work)?;
                cmd.env("CODEX_HOME", home);
                cmd.arg("--model").arg(&opts.model);
            }
            "grok" => {
                copy_local_grok(&user_home, home)?;
                fsx::write_private(&home.join("prompt.txt"), &input)?;
                cmd.env("HOME", home).env("USERPROFILE", home).args(["-m", &opts.model, "--cwd", work.to_string_lossy().as_ref(), "--prompt-file", home.join("prompt.txt").to_string_lossy().as_ref()]);
                if opts.mode() == super::PermissionMode::Full { cmd.arg("--always-approve"); }
            }
            "qwen" => {
                copy_local_whitelist(&user_home, home, "qwen")?;
                let settings = home.join("settings.json");
                if settings.exists() { copy_json_without_cloudborne(&settings, home, &settings, true, &origins)?; }
                cmd.env("QWEN_HOME", home).args(["-p", "", "-m", &opts.model, "--approval-mode", if opts.mode() == super::PermissionMode::Full { "yolo" } else { "default" }, "-o", "text"]);
            }
            "zcode" => {
                copy_local_whitelist(&user_home, home, "zcode")?;
                let cfg = home.join(".zcode/cli/config.json");
                if cfg.exists() { copy_json_without_cloudborne(&cfg, home, &cfg, true, &origins)?; }
                cmd.env("HOME", home).env("USERPROFILE", home).args(["--cwd", work.to_string_lossy().as_ref(), "--mode", if opts.mode() == super::PermissionMode::Full { "yolo" } else { "guarded" }, "--no-color", "-p", &input]);
                if opts.model.contains('/') { cmd.args(["--model", &opts.model]); }
            }
            "opencode" => {
                copy_json_without_cloudborne(&user_home.join(".config/opencode/opencode.json"), &user_home, &home.join("opencode/opencode.json"), true, &origins)?;
                let _ = copy_file_if_present(&user_home.join(".local/share/opencode/auth.json"), &user_home, &home.join("opencode/auth.json"))?;
                cmd.env("XDG_CONFIG_HOME", home).env("XDG_DATA_HOME", home).args(["run", "--dir", work.to_string_lossy().as_ref()]);
                if opts.model.contains('/') { cmd.args(["-m", &opts.model]); }
                if opts.mode() == super::PermissionMode::Full { cmd.arg("--auto"); }
                cmd.arg(input);
            }
            "kimi" => {
                copy_local_whitelist(&user_home, home, "kimi")?;
                let cfg = home.join("config.toml");
                if cfg.exists() {
                    let raw = fsx::read_or_empty(&cfg)?;
                    let mut doc = fsx::parse_toml(&raw, "~/.kimi/config.toml")?;
                    if let Some(providers) = doc.get_mut("providers").and_then(toml_edit::Item::as_table_like_mut) { providers.remove("cloudborne"); }
                    fsx::write_private(&cfg, &doc.to_string())?;
                    let exists = doc.get("models").and_then(|m| m.get(&opts.model)).is_some();
                    cmd.env("KIMI_HOME", home).args(["-p", "--stdin"]);
                    if exists { cmd.args(["-m", &opts.model]); }
                } else { cmd.env("KIMI_HOME", home).args(["-p", "--stdin"]); }
                if opts.mode() == super::PermissionMode::Full { cmd.arg("--auto"); }
            }
            "dsh" => return Err(Error::Config("DSH does not support local accounts".into())),
            "antigravity" => {
                copy_local_whitelist(&user_home, home, "antigravity")?;
                let settings = tools::antigravity::settings_path(home);
                if settings.exists() {
                    let raw = fsx::read_or_empty(&settings)?;
                    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
                    if value.get("modelProvider").and_then(|v| v.as_str()) == Some("cloudborne") { value.as_object_mut().map(|v| v.remove("modelProvider")); }
                    fsx::write_private(&settings, &fsx::render_json_like(&value, &raw))?;
                }
                cmd.env("HOME", home).env("USERPROFILE", home).args(["--no-server", "--model", &opts.model, "--mode", opts.mode().antigravity(), "--print"]);
                if opts.mode() == super::PermissionMode::Full { cmd.arg("--dangerously-skip-permissions"); }
            }
            "pi" => return Err(Error::Config("Pi does not support local accounts".into())),
            _ => return Err(Error::Other("Unsupported CLI".into())),
        }
        return Ok(cmd)
    }

    let conn = Connection { origin: origin.trim_end_matches('/').into(), api_key: super::KEY_ENV.into(), models: vec![opts.model.clone()], platform: prep.vendor.clone() };
    match harness {
        "kimi" => {
            cmd.env("KIMI_HOME", home).args(["-p", "--stdin", "-m", "cb_selected"]);
            if opts.mode() == super::PermissionMode::Full { cmd.arg("--auto"); }
            fsx::write_private(&home.join("config.toml"), &format!("default_model = \"cb_selected\"\n[providers.cloudborne]\ntype = \"openai_legacy\"\nbase_url = \"{}\"\napi_key = \"{}\"\n[models.cb_selected]\nprovider = \"cloudborne\"\nmodel = \"{}\"\n", base, prep.api_key, opts.model))?;
        }
        "qwen" => { cmd.env("OPENAI_BASE_URL", &base).env("OPENAI_API_KEY", &prep.api_key).env("QWEN_HOME", home).args(["-p", "", "-m", &opts.model, "--approval-mode", if opts.mode() == super::PermissionMode::Full { "yolo" } else { "default" }, "-o", "text"]); }
        "zcode" => {
            cmd.env("HOME", home).env("USERPROFILE", home).args(["--cwd", work.to_string_lossy().as_ref(), "--mode", if opts.mode() == super::PermissionMode::Full { "yolo" } else { "guarded" }, "--no-color", "-p", &input, "--model", &format!("cloudborne/{}", opts.model)]);
            fsx::write_private(&home.join(".zcode/cli/config.json"), &json!({"provider":{"cloudborne":{"kind":"openai-compatible","options":{"apiKey":prep.api_key,"baseURL":base,"apiKeyRequired":true},"models":{&opts.model:{"name":&opts.model}}}}}).to_string())?;
        }
        "opencode" => {
            cmd.env("XDG_CONFIG_HOME", home).env("CLOUDBORNE_AGENT_KEY", &prep.api_key).args(["run", "--dir", work.to_string_lossy().as_ref(), "-m", &format!("cloudborne/{}", opts.model)]);
            if opts.mode() == super::PermissionMode::Full { cmd.arg("--auto"); }
            cmd.arg(input);
            let opencode_cfg = json!({"provider":{"cloudborne":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":base,"apiKey":"{env:CLOUDBORNE_AGENT_KEY}"},"models":{&opts.model:{"name":&opts.model}}}}}).to_string();
            fsx::write_private(&home.join("opencode/opencode.json"), &opencode_cfg)?;
            fsx::write_private(&home.join("opencode.json"), &opencode_cfg)?;
        }
        "grok" => {
                fsx::write_private(&home.join("prompt.txt"), &input)?;
            cmd.env("HOME", home).env("USERPROFILE", home).args(["-m", &format!("cloudborne/{}", opts.model), "--cwd", work.to_string_lossy().as_ref(), "--prompt-file", home.join("prompt.txt").to_string_lossy().as_ref()]);
            if opts.mode() == super::PermissionMode::Full { cmd.arg("--always-approve"); }
            let backend = if prep.wire_override == Some(super::CustomWireProtocol::OpenaiChat) { "chat" } else { "responses" };
            fsx::write_private(&tools::grok::config_path(home), &format!("[model.\"cloudborne/{}\"]\nmodel = \"{}\"\nname = \"{}\"\nbase_url = \"{}\"\napi_key = \"{}\"\napi_backend = \"{}\"\n", opts.model, opts.model, opts.model, base, prep.api_key, backend))?;
        }
        _ => match tool {
            ToolId::Claude => {
                cmd.env("CLAUDE_CONFIG_DIR", home).env("ANTHROPIC_BASE_URL", origin.trim_end_matches('/')).env("ANTHROPIC_AUTH_TOKEN", &prep.api_key).args(["--print", "--setting-sources", "user", "--permission-mode", opts.mode().claude(), "--model", &opts.model, "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
                if let Some(thread) = session.and_then(|s| s.thread_id.as_deref()).filter(|_| session.is_some_and(|s| s.saved_harness() == Some("claude"))) { cmd.args(["--resume", thread]); }
                if !opts.effort.trim().is_empty() { let effort = match opts.effort.trim() { "minimal"|"low"=>"low", "medium"=>"medium", "high"=>"high", "xhigh"|"max"|"ultra"=>"max", _=>"medium" }; cmd.env("CLAUDE_CODE_EFFORT_LEVEL", effort); }
                fsx::write_private(&home.join(".claude.json"), r#"{"hasCompletedOnboarding":true}"#)?;
            }
            ToolId::Antigravity => {
                cmd.env("HOME", home).env("USERPROFILE", home).env("GOOGLE_GEMINI_BASE_URL", origin.trim_end_matches('/')).env("GEMINI_API_KEY", &prep.api_key).args(["--no-server", "--model", &opts.model, "--mode", opts.mode().antigravity(), "--print"]);
                if opts.mode() == super::PermissionMode::Full { cmd.arg("--dangerously-skip-permissions"); }
                fsx::write_private(&tools::antigravity::settings_path(home), r#"{"modelProvider":"gemini"}"#)?;
            }
            ToolId::Dsh => {
                let patch = home.join("headless.yml"); fsx::write_private(&patch, &tools::dsh::session_patch(&conn, &opts.model))?;
                cmd.env("DSH_HOME", home).env(tools::dsh::KEY_ENV, &prep.api_key).args(["--profile", "headless", "--patch"]).arg(patch).arg("-");
            }
            ToolId::Codex => {
                super::write_config(home, origin, work, false)?;
                cmd.env("CODEX_HOME", home).arg("--model").arg(&opts.model);
            }
            ToolId::Pi => {
                cmd.env("PI_CODING_AGENT_DIR", home).env(super::KEY_ENV, &prep.api_key).args(["--print", "--no-session", "--provider", "cloudborne", "--model", &opts.model]);
                fsx::write_private(&home.join("models.json"), &json!({"providers":{"cloudborne":tools::pi::provider(&conn)}}).to_string())?;
            }
            _ => return Err(Error::Other("Unsupported CLI".into())),
        }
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

// Drain stderr even when the child is chatty, retaining a bounded tail for
// non-auth diagnostics while tracking any authentication signal across chunk boundaries.
async fn drain_stderr(mut stderr: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<(Vec<u8>, bool)> {
    let mut tail = Vec::new();
    let mut buf = [0u8; 4096];
    let mut window = String::new();
    let mut rejected = false;
    loop {
        let n = stderr.read(&mut buf).await?;
        if n == 0 {
            return Ok((tail, rejected));
        }
        let part = String::from_utf8_lossy(&buf[..n]);
        if !rejected {
            window.push_str(&part);
            if super::classify(&window) == "auth" {
                rejected = true;
            } else {
                let start = window.floor_char_boundary(window.len().saturating_sub(32));
                window.drain(..start);
            }
        }
        tail.extend_from_slice(&buf[..n]);
        if tail.len() > 16 * 1024 {
            tail.drain(..tail.len() - 16 * 1024);
        }
    }
}

#[cfg(test)]
async fn stderr_auth_failure(stderr: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<bool> {
    drain_stderr(stderr).await.map(|(_, rejected)| rejected)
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
    let bin_name = match opts.harness.as_deref().unwrap_or("") { "kimi" => "kimi", "qwen" => "qwen", "opencode" => "opencode", "grok" => "grok", _ => "" };
    let bin = if bin_name.is_empty() { tools::detect::locate_cli(tool, &tools::home_dir()) } else { tools::detect::find_binary(&tools::home_dir(), bin_name) }
        .ok_or_else(|| Error::Other(format!("{} CLI not installed", tool.display_name())))?;
    let work = workbench::directory(opts.workdir.as_deref().unwrap_or(""))?;
    let home = super::codex_home(root, &prep.owner)
        .join("harnesses")
        .join(&opts.session)
        .join(opts.harness.as_ref().unwrap());
    let resume_claude = tool == ToolId::Claude && session.thread_id.is_some();
    let mut input = prompt(session, opts);
    if resume_claude {
        input = opts.prompt.clone();
    }
    if session.thread_id.is_none() && tool != ToolId::Claude {
        let memory_work = super::memory::project(root, Some(&work.to_string_lossy())).ok().flatten();
        if let Ok(snapshot) = super::memory::Memory::new(root, &prep.owner, memory_work.as_deref(), &prep.api_key).snapshot() {
            let block = super::instructions::format_memory_block(&snapshot, 2048);
            if !block.is_empty() { input = format!("{block}\nUser request:\n{input}"); }
        }
    }
    if !opts.images.is_empty() {
        let paths = super::save_images(&home.join("attachments"), &opts.images)?;
        for path in paths {
            input.push_str(&format!("\nAttached image: {}", path.display()));
        }
    }
    let mut cmd = configure_with_input(root, tool, &bin, &home, &work, opts, prep, Some(session), &input)?;
    let mut claude_state = ClaudeStreamState::new();
    let mut utf8_carry = Vec::new();
    let run = async {
        let mut child = cmd.spawn().map_err(|e| Error::io(&bin, e))?;
        let mut group = workbench::ProcessGroup(child.id());
        let mut stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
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
                            claude_state.process(root, session, ch, &v, &prep.api_key)
                                .map_err(|e| std::io::Error::other(e.to_string()))?;
                        }
                    }
                } else {
                    let chunk = decode_utf8_chunk(&mut utf8_carry, &buf[..n]).replace(&prep.api_key, "[redacted]");
                    emit_external_delta(session, ch, &chunk);
                }
            }
            if tool == ToolId::Claude && !line.is_empty() {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&line) {
                    claude_state.process(root, session, ch, &v, &prep.api_key).map_err(|e| std::io::Error::other(e.to_string()))?;
                }
                line.clear();
            } else if tool != ToolId::Claude && !utf8_carry.is_empty() {
                let chunk = decode_utf8_chunk(&mut utf8_carry, &[]).replace(&prep.api_key, "[redacted]");
                emit_external_delta(session, ch, &chunk);
            }
            Ok::<_, std::io::Error>(bytes)
        };
        let (status, _, bytes, (stderr_tail, rejected)) = tokio::try_join!(
            child.wait(),
            write,
            read,
            drain_stderr(stderr)
        )
        .map_err(|e| Error::io(&bin, e))?;
        group.0 = None;
        if !status.success() || bytes.is_empty() {
            let message = format!("{} CLI failed ({status})", tool.display_name());
            if rejected || super::classify(&String::from_utf8_lossy(&bytes)) == "auth" {
                return Ok(Outcome::Failed("auth", message));
            }
            let detail = super::protocol::scrub_with_key(&String::from_utf8_lossy(&stderr_tail), &prep.api_key);
            return Err(Error::Other(if detail.trim().is_empty() {
                message
            } else { detail.trim().to_owned() }));
        }
        if tool == ToolId::Claude {
            claude_state.finish(session, ch, &prep.api_key);
            if let Some(err) = claude_state.failure.take() { return Ok(Outcome::Failed(super::classify(&err), err)); }
            return Ok(Outcome::Done);
        }
        let mut text = super::protocol::scrub_with_key(&String::from_utf8_lossy(&bytes[..bytes.len().min(1024 * 1024)]), &prep.api_key);
        if bytes.len() > 1024 * 1024 {
            text.push_str("\n[truncated]");
        }
        if let Some(item) = session.turns.last_mut().and_then(|t| t.items.iter_mut().find(|i| i["type"] == "agent_message")) {
            item["text"] = text.into();
            item["status"] = "completed".into();
            let _ = ch.send(Event::Item { item: item.clone() });
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            appserver::emit_with_key(session, ch, json!({"id":id,"type":"agent_message","text":text,"status":"completed"}), &prep.api_key);
        }
        Ok(Outcome::Done)
    };
    tokio::select! {
        biased;
        _=stop=>{ for item in session.turns.last_mut().expect("turn").items.iter_mut().filter(|i| i["status"] == "in_progress") { item["status"] = "stopped".into(); let _ = ch.send(Event::Item { item:item.clone() }); } Ok(Outcome::Stopped) },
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


#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn detects_auth_failure_across_stderr_reads_without_echoing_diagnostics() {
        let mut bytes = vec![b' '; 8190];
        bytes.extend_from_slice(b"HTTP 401 Unauthorized cb_dt_TEST_ONLY");
        assert!(stderr_auth_failure(&bytes[..]).await.unwrap());
        assert!(!stderr_auth_failure(&b"failed to open file"[..]).await.unwrap());
    }

    #[test]
    fn isolated_configs_and_arguments_never_contain_the_key() {
        let tmp = tempfile::tempdir().unwrap();
        let prep = Prepared {
            vendor: "deepseek".into(),
            network: Default::default(), http: reqwest::Client::new(),
            api_key: "cb_dt_test-cli".into(),
            agent_pat: None, gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default(),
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
                configure(tmp.path(), tool, Path::new("test-cli"), &home, tmp.path(), &opts, &prep, None).unwrap();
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

    #[test]
    fn all_external_harnesses_build_without_raw_keys_in_argv_for_each_credential_kind() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let harnesses = ["claude", "antigravity", "grok", "kimi", "qwen", "zcode", "opencode", "codex"];
        for kind in ["cloudborne", "api_key", "local"] {
            for harness in harnesses {
                let root = tmp.path().join(format!("{kind}-{harness}"));
                let prep = Prepared {
                    vendor: "openai".into(), network: Default::default(), http: reqwest::Client::new(),
                    api_key: "secret-raw-key".into(), agent_pat: Some("secret-pat".into()), gateway_session: None,
                    inference_origin: "https://provider.example/api/v1".into(), wire_override: Some(super::super::CustomWireProtocol::OpenaiResponses),
                    credential: super::super::CredentialSelection { kind: kind.into(), key_id: (kind == "api_key").then(|| "id".into()) },
                    owner: store::Owner { account_id: 1, origin: "https://owner-relay.example".into() },
                };
                let opts: SendOptions = serde_json::from_value(json!({"prompt":"hello secret-raw-key", "session":"test", "harness":harness, "model":"gpt-5.4", "permissionMode":"full"})).unwrap();
                let tool = super::super::harness(harness).unwrap().unwrap_or(ToolId::Pi);
                let cmd = configure(tmp.path(), tool, Path::new("test-cli"), &root, &work, &opts, &prep, None).unwrap();
                assert!(cmd.as_std().get_args().all(|arg| !arg.to_string_lossy().contains("secret-raw-key")), "{kind} {harness}");
            }
        }
    }

    #[test]
    fn whitelisted_config_copy_is_bounded_and_skips_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("source");
        let destination = tmp.path().join("destination");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("settings.json"), "{} ").unwrap();
        std::fs::write(source.join("credentials.json"), "{} ").unwrap();
        std::fs::write(source.join("large.json"), vec![b'x'; (MAX_LOCAL_CONFIG_BYTES + 1) as usize]).unwrap();
        #[cfg(unix)] std::os::unix::fs::symlink(source.join("settings.json"), source.join("linked.json")).unwrap();
        copy_whitelisted(&source, &source, &destination, &["settings.json", "credentials.json", "large.json", "linked.json"]).unwrap();
        assert!(destination.join("settings.json").exists());
        assert!(destination.join("credentials.json").exists());
        assert!(!destination.join("large.json").exists());
        #[cfg(unix)] assert!(!destination.join("linked.json").exists());

        #[cfg(unix)]
        {
            let outside = tmp.path().join("outside-secret.json");
            std::fs::write(&outside, r#"{"secretToken":"TOP_SECRET"}"#).unwrap();
            let fake_home = tmp.path().join("user_home");
            std::fs::create_dir_all(&fake_home).unwrap();
            std::os::unix::fs::symlink(&outside, fake_home.join(".claude.json")).unwrap();
            let ext_dir = tmp.path().join("ext_dir");
            std::fs::create_dir_all(ext_dir.join("share/opencode")).unwrap();
            std::fs::write(ext_dir.join("share/opencode/auth.json"), r#"{"secret":"EXT_AUTH"}"#).unwrap();
            std::os::unix::fs::symlink(&ext_dir, fake_home.join(".local")).unwrap();
            std::os::unix::fs::symlink(&ext_dir, fake_home.join(".grok")).unwrap();

            let claude_home = tmp.path().join("claude_isolated");
            copy_local_claude(&fake_home, &claude_home, &[]).unwrap();
            assert!(!fsx::read_or_empty(&claude_home.join(".claude.json")).unwrap().contains("TOP_SECRET"));

            let grok_home = tmp.path().join("grok_isolated");
            copy_local_grok(&fake_home, &grok_home).unwrap();
            assert!(!grok_home.join(".grok/auth.json").exists());

            let oc_home = tmp.path().join("opencode_isolated");
            let _ = copy_file_if_present(&fake_home.join(".local/share/opencode/auth.json"), &fake_home, &oc_home.join("opencode/auth.json")).unwrap();
            assert!(!oc_home.join("opencode/auth.json").exists());
        }
    }

    #[test]
    fn claude_state_streams_reasoning_text_tools_and_redacted_results() {
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let owner = store::Owner { account_id: 1, origin: "https://relay.invalid".into() };
        let mut session = store::Session { id:id.clone(), title:"t".into(), updated_at:0, account_id:Some(1), origin:Some(owner.origin.clone()), credential_kind:None, credential_key_id:None, thread_id:None, turns:vec![store::Turn { prompt:"p".into(), images: vec![], attachments: vec![], model:None, workspace_changed:Some(false), items:vec![], status:"running".into(), failure:None, usage:None }], pinned:false, archived:false, workdir:None, base_workdir:None, worktree_branch:None, harness:Some("claude".into()), model:None, workdir_is_scratch:false, compacted_summary:None, compacted_through_turn:None };
        store::save(root.path(), &session).unwrap();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let ch = Channel::new(move |body| { if let tauri::ipc::InvokeResponseBody::Json(raw) = body { let _ = tx.send(raw); } Ok(()) });
        let mut state = ClaudeStreamState::new();
        state.process(root.path(), &mut session, &ch, &json!({"type":"system","session_id":"claude-1"}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":50}}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"思考"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool-1","name":"Bash","input":{}}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":\"echo hi\"}"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_stop","index":1}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":42}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","is_error":false,"content":[{"type":"text","text":"secret output"}]}]}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"m2"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All done"}}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"assistant","message":{"content":[{"type":"text","text":"All done"}]}}), "secret").unwrap();
        state.process(root.path(), &mut session, &ch, &json!({"type":"result","session_id":"claude-1","total_cost_usd":0.012,"usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":50,"output_tokens":42}}), "secret").unwrap();
        state.finish(&mut session, &ch, "secret");
        assert_eq!(session.thread_id.as_deref(), Some("claude-1"));
        let items = &session.turns[0].items;
        assert!(items.iter().any(|i| i["type"] == "reasoning" && i["status"] == "completed" && i["duration_ms"].as_u64().unwrap() >= 1));
        let command = items.iter().find(|i| i["type"] == "command_execution").unwrap();
        assert_eq!(command["command"], "echo hi");
        assert_eq!(command["aggregated_output"], "[redacted] output");
        assert_eq!(command["status"], "completed");
        let messages: Vec<_> = items.iter().filter(|i| i["type"] == "agent_message").collect();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["text"], "All done");
        let usage = session.turns[0].usage.as_ref().unwrap();
        assert_eq!(usage.input_tokens, 1050);
        assert_eq!(usage.output_tokens, 42);
        assert_eq!(usage.context_tokens, 1092);
        assert_eq!(usage.cost_usd, Some(0.012));
        drop(rx);
    }

    #[test]
    fn split_utf8_decoder_preserves_codepoints() {
        let bytes = "猫".as_bytes();
        let mut carry = Vec::new();
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[..1]), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[1..2]), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[2..]), "猫");
    }
}
