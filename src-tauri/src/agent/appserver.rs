//! Runs a turn through `codex app-server` (JSON lines over stdio). Unlike
//! `codex exec --json` it streams the reply and the thinking summary as they
//! are written, and lets the model stop mid-turn to ask the user a question
//! (`request_user_input`). One process per turn: handshake, start or resume
//! the thread, start the turn, then follow it until `turn/completed`.
//!
//! Items are converted to the shape `codex exec --json` used, so the UI and
//! the sessions saved by older versions keep working.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tauri::ipc::Channel;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep_until, timeout, Instant};

use super::{instructions, protocol, store, upsert, Event, Outcome, Prepared, SendOptions};
use crate::error::{Error, Result};

/// The user's answer to a question: the request it answers, and the chosen
/// labels (or typed text) by question id.
pub type Answer = (String, BTreeMap<String, Vec<String>>);

/// How long a stopped turn gets to wind down before the process is killed.
const STOP_GRACE: Duration = Duration::from_secs(3);
/// Handshake calls answer at once; this only guards against a hung process.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------- requests

pub fn initialize_params() -> Value {
    json!({
        "clientInfo": { "name": "cloudborne_desktop", "title": "Cloudborne", "version": env!("CARGO_PKG_VERSION") },
        // request_user_input is still marked experimental.
        "capabilities": { "experimentalApi": true },
    })
}

/// `thread/start` for a new task, `thread/resume` to continue one.
pub fn thread_request(thread: Option<&str>, model: &str, cwd: &Path, instructions: &str, mode: super::PermissionMode) -> (&'static str, Value) {
    let mut p = json!({
        "model": model,
        "cwd": cwd,
        "approvalPolicy": if mode == super::PermissionMode::Ask { "on-request" } else { "never" },
        "sandbox": mode.codex_sandbox(),
        "developerInstructions": instructions,
    });
    match thread {
        Some(id) => {
            p["threadId"] = id.into();
            ("thread/resume", p)
        }
        None => ("thread/start", p),
    }
}

/// Codex's model catalog asks for no reasoning summary by default, so the
/// turn has to ask for one or no thinking ever arrives.
pub fn turn_params(thread: &str, prompt: &str, images: &[PathBuf], model: &str, effort: &str) -> Value {
    let mut input = vec![json!({ "type": "text", "text": prompt, "text_elements": [] })];
    input.extend(images.iter().map(|p| json!({ "type": "localImage", "path": p })));
    let effort = super::codex_effort(model, effort);
    json!({ "threadId": thread, "input": input, "model": model, "effort": effort, "summary": "auto" })
}

pub fn answer_result(answers: &BTreeMap<String, Vec<String>>) -> Value {
    let map: Map<String, Value> = answers.iter().map(|(k, v)| (k.clone(), json!({ "answers": v }))).collect();
    json!({ "answers": map })
}

// ---------------------------------------------------------------- items

fn status(item: &Value, done: bool) -> &str {
    match item.get("status").and_then(Value::as_str) {
        Some("inProgress") => "in_progress",
        Some(s) => s,
        None if done => "completed",
        None => "in_progress",
    }
}

/// An app-server item in the shape `codex exec --json` used. `done` says
/// whether it has finished; `ms` is how long it took, when known. Items the
/// UI does not show (the user's own message, sub-agents, …) give `None`.
pub fn convert(item: &Value, done: bool, ms: Option<i64>) -> Option<Value> {
    let id = item.get("id")?.as_str()?;
    let s = |k: &str| item.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    Some(match item.get("type")?.as_str()? {
        "agentMessage" => json!({ "id": id, "type": "agent_message", "text": s("text"), "status": if done { "completed" } else { "in_progress" } }),
        "reasoning" => {
            let parts: Vec<&str> = item.get("summary").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
            let mut v = json!({ "id": id, "type": "reasoning", "text": parts.join("\n\n"), "status": if done { "completed" } else { "in_progress" } });
            if let Some(ms) = ms {
                v["duration_ms"] = ms.into();
            }
            v
        }
        "commandExecution" => json!({
            "id": id,
            "type": "command_execution",
            "command": s("command"),
            "aggregated_output": s("aggregatedOutput"),
            "exit_code": item.get("exitCode").cloned().unwrap_or(Value::Null),
            "status": status(item, done),
        }),
        "fileChange" => {
            let changes: Vec<Value> = item
                .get("changes")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|c| {
                    let mut change = json!({ "path": c.get("path").cloned().unwrap_or_default(), "kind": c.pointer("/kind/type").cloned().unwrap_or_else(|| "update".into()) });
                    if let Some(diff) = c.get("diff").and_then(Value::as_str).filter(|d| !d.is_empty()) {
                        let scrubbed = protocol::scrub(diff);
                        if scrubbed.len() <= 16 * 1024 {
                            change["diff"] = scrubbed.into();
                        }
                        for (key, marker) in [("additions", '+'), ("deletions", '-')] {
                            if c.get(key).and_then(Value::as_u64).is_none() {
                                let count = diff.lines().filter(|line| {
                                    line.starts_with(marker) && !line.starts_with(if marker == '+' { "+++" } else { "---" })
                                }).count();
                                change[key] = count.into();
                            }
                        }
                    }
                    for key in ["additions", "deletions"] {
                        if let Some(count) = c.get(key).and_then(Value::as_u64) {
                            change[key] = count.into();
                        }
                    }
                    change
                })
                .collect();
            json!({ "id": id, "type": "file_change", "changes": changes, "status": status(item, done) })
        }
        "mcpToolCall" => json!({ "id": id, "type": "mcp_tool_call", "server": s("server"), "tool": s("tool"), "status": status(item, done) }),
        "webSearch" => json!({ "id": id, "type": "web_search", "query": s("query") }),
        _ => return None,
    })
}

/// The turn's plan (`turn/plan/updated`) as the checklist item exec used.
pub fn plan_item(turn: &str, plan: &Value) -> Value {
    let items: Vec<Value> = plan
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| json!({ "text": s.get("step").cloned().unwrap_or_default(), "completed": s.get("status").and_then(Value::as_str) == Some("completed") }))
        .collect();
    json!({ "id": format!("plan-{turn}"), "type": "todo_list", "items": items })
}

/// Assigns a fresh local request UUID so raw JSON-RPC IDs never enter IPC or
/// disk and distinct secret-like RPC IDs cannot collide in `asking`.
fn register_question(
    asking: &mut HashMap<String, Value>,
    rpc_id: Value,
    params: &Value,
) -> Result<Value> {
    let request = uuid::Uuid::new_v4().to_string();
    let mut item = question_item(&request, params)?;
    item["id"] = json!(format!("ask-{request}"));
    asking.insert(request, rpc_id);
    Ok(item)
}

/// A `request_user_input` call as a transcript item the UI draws as a card.
pub fn question_item(request: &str, params: &Value) -> Result<Value> {
    let mut questions = params["questions"].clone();
    let list = questions.as_array_mut().filter(|qs| !qs.is_empty())
        .ok_or_else(|| Error::Other("Provide at least one question".into()))?;
    for question in list {
        if !question["id"].is_string() || !question["question"].is_string() {
            return Err(Error::Other("Provide questions with id and question".into()));
        }
        if question.get("header").is_some_and(|v| !v.is_null() && !v.is_string()) {
            return Err(Error::Other("Question header must be a string".into()));
        }
        // Free-text questions may omit options or supply null.
        let Some(options) = question.get_mut("options").filter(|v| !v.is_null()) else { continue };
        let options = options.as_array_mut()
            .ok_or_else(|| Error::Other("Question options must be an array".into()))?;
        for option in options {
            if option.is_string() {
                *option = json!({"label":option.take()});
            }
            if !option["label"].as_str().is_some_and(|label| !label.trim().is_empty())
                || option.get("description").is_some_and(|v| !v.is_string())
            {
                return Err(Error::Other("Each option needs a non-empty string label and an optional string description".into()));
            }
        }
    }
    Ok(json!({
        "id": params.get("itemId").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("ask-{request}")),
        "type": "question",
        "request": request,
        "questions": questions,
        "status": "pending",
    }))
}

/// Records the answers on the question; answers to secret questions are
/// sent to the model but never written to the transcript.
pub fn mark_answered(item: &mut Value, answers: &BTreeMap<String, Vec<String>>, api_key: &str) {
    let secret: Vec<&str> = item["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|q| q.get("isSecret").and_then(Value::as_bool) == Some(true))
        .filter_map(|q| q.get("id").and_then(Value::as_str))
        .collect();
    let shown: Map<String, Value> = answers
        .iter()
        .map(|(k, v)| (k.clone(), if secret.contains(&k.as_str()) { json!(["••••••"]) } else { json!(v) }))
        .collect();
    item["answers"] = Value::Object(shown);
    item["status"] = "answered".into();
    super::scrub_value(item, api_key);
}

// ---------------------------------------------------------------- the turn

/// The app-server's stdio, with the messages that arrived while waiting for
/// a response kept for the main loop.
struct Conn {
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    next_id: i64,
    backlog: VecDeque<Value>,
}

fn rpc_result(response: &Value, api_key: &str) -> Result<Value> {
    if let Some(error) = response.get("error") {
        let message = error["message"].as_str().unwrap_or("request failed");
        return Err(Error::Other(protocol::scrub_with_key(message, api_key)));
    }
    Ok(response.get("result").cloned().unwrap_or(Value::Null))
}

impl Conn {
    async fn write(&mut self, v: &Value) -> Result<()> {
        let mut line = v.to_string();
        line.push('\n');
        let io = |e: std::io::Error| Error::Other(format!("codex app-server: {e}"));
        self.stdin.write_all(line.as_bytes()).await.map_err(io)?;
        self.stdin.flush().await.map_err(io)
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<i64> {
        self.next_id += 1;
        let id = self.next_id;
        self.write(&json!({ "id": id, "method": method, "params": params })).await?;
        Ok(id)
    }

    /// Sends a request and waits for its response.
    async fn call(&mut self, method: &str, params: Value, api_key: &str) -> Result<Value> {
        let id = self.request(method, params).await?;
        let wait = async {
            loop {
                let Some(line) = self.lines.next_line().await.ok().flatten() else {
                    return Err(Error::Other(format!("codex app-server exited during {method}")));
                };
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if v.get("method").is_none() && v.get("id") == Some(&json!(id)) {
                    return rpc_result(&v, api_key);
                }
                self.backlog.push_back(v);
            }
        };
        timeout(CALL_TIMEOUT, wait).await.map_err(|_| Error::Other(format!("codex app-server did not answer {method}")))?
    }
}

/// One independent stream per item. Only safe deltas reach either sink.
#[derive(Default)]
pub(super) struct DeltaStreams {
    items: HashMap<String, (&'static str, protocol::StreamScrubber)>,
}

impl DeltaStreams {
    fn field(kind: &str) -> &'static str {
        if kind == "command_execution" { "aggregated_output" } else { "text" }
    }

    fn push(&mut self, id: &str, kind: &'static str, text: &str, api_key: &str) -> String {
        let (_, stream) = self.items.entry(id.to_owned()).or_insert_with(|| (kind, Default::default()));
        stream.push(text, api_key)
    }

    pub fn append(
        &mut self, session: &mut store::Session, ch: &Channel<Event>, id: &str,
        kind: &'static str, text: &str, api_key: &str,
    ) {
        let id = protocol::scrub_with_key(id, api_key);
        let safe = self.push(&id, kind, text, api_key);
        Self::deliver(session, ch, &id, kind, safe);
    }

    fn deliver(session: &mut store::Session, ch: &Channel<Event>, id: &str, item_type: &'static str, text: String) {
        if text.is_empty() {
            return;
        }
        let field = Self::field(item_type);
        let items = &mut session.turns.last_mut().expect("turn").items;
        if let Some(item) = items.iter_mut().find(|item| item["id"] == id) {
            match &mut item[field] {
                Value::String(current) => current.push_str(&text),
                slot => *slot = Value::String(text.clone()),
            }
        } else {
            items.push(json!({"id":id, "type":item_type, field:text, "status":"in_progress"}));
        }
        let _ = ch.send(Event::Delta { id: id.to_owned(), item_type, field, text });
    }

    fn start(&mut self, session: &mut store::Session, ch: &Channel<Event>, mut item: Value, api_key: &str) {
        let id = protocol::scrub_with_key(item["id"].as_str().unwrap_or(""), api_key);
        if self.items.contains_key(&id) || session.turns.last().unwrap().items.iter().any(|x| x["id"] == id) {
            return;
        }
        // Initial text may itself end halfway through a credential.
        let kind = match item["type"].as_str() {
            Some("command_execution") => Some("command_execution"),
            Some("agent_message") => Some("agent_message"),
            Some("reasoning") => Some("reasoning"),
            _ => None,
        };
        if let Some(kind) = kind {
            let field = Self::field(kind);
            let initial = item[field].as_str().unwrap_or("");
            item[field] = self.push(&id, kind, initial, api_key).into();
        }
        emit_with_key(session, ch, item, api_key);
    }

    fn complete(
        &mut self, session: &mut store::Session, ch: &Channel<Event>,
        item: &Value, ms: Option<i64>, api_key: &str,
    ) {
        let id = protocol::scrub_with_key(item["id"].as_str().unwrap_or(""), api_key);
        let mut completed = convert(item, true, ms);
        if let Some((kind, mut stream)) = self.items.remove(&id) {
            Self::deliver(session, ch, &id, kind, stream.finish());
        }
        // Some completion messages contain only metadata. Preserve previously
        // scrubbed command and streamed transcript fields instead of overwriting
        // them with the converter's empty defaults.
        if let Some(snapshot) = &mut completed {
            let kind = snapshot["type"].as_str().unwrap_or("");
            let items = &session.turns.last().expect("turn").items;
            if let Some(previous) = items.iter().find(|x| x["id"] == id && x["type"] == kind) {
                for field in match kind {
                    "command_execution" => ["command", "aggregated_output"].as_slice(),
                    "agent_message" | "reasoning" => ["text"].as_slice(),
                    _ => [].as_slice(),
                } {
                    if snapshot[field] == "" && previous[field].as_str().is_some_and(|v| !v.is_empty()) {
                        snapshot[field] = previous[field].clone();
                    }
                }
            }
        }
        if let Some(snapshot) = completed {
            emit_with_key(session, ch, snapshot, api_key);
        }
    }

    pub fn finish(&mut self, session: &mut store::Session, ch: &Channel<Event>) {
        for (id, (kind, mut stream)) in self.items.drain() {
            Self::deliver(session, ch, &id, kind, stream.finish());
        }
    }
}

pub(super) fn emit_with_key(session: &mut store::Session, ch: &Channel<Event>, mut item: Value, api_key: &str) {
    super::scrub_value(&mut item, api_key);
    upsert(&mut session.turns.last_mut().expect("turn").items, item.clone());
    let _ = ch.send(Event::Item { item });
}

enum Next {
    Stop,
    Answer(Answer),
    Kill,
    Line(Option<String>),
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn drive(
    root: &Path,
    bin: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    session: &mut store::Session,
    ch: &Channel<Event>,
    mut stop_rx: oneshot::Receiver<()>,
    mut answer_rx: mpsc::UnboundedReceiver<Answer>,
) -> Result<Outcome> {
    let work = opts.workdir.as_deref().map(PathBuf::from).unwrap_or_else(crate::tools::home_dir);
    let tmp = root.join("tmp").join(&opts.session);
    let images = super::save_images(&tmp, &opts.images)?;

    let mut cmd = super::codex_command(root, bin, prep, &work, Some(session))?;
    cmd.arg("app-server");
    let mut child = cmd.spawn().map_err(|e| Error::io(bin, e))?;
    let stderr = child.stderr.take().expect("piped stderr");
    let stderr_tail = tokio::spawn(super::tail(stderr));
    let mut conn = Conn {
        stdin: child.stdin.take().expect("piped stdin"),
        lines: BufReader::new(child.stdout.take().expect("piped stdout")).lines(),
        next_id: 0,
        backlog: VecDeque::new(),
    };

    let mut streams = DeltaStreams::default();
    let outcome = follow(
        &mut conn, root, opts, prep, &work, &images, session, ch,
        &mut stop_rx, &mut answer_rx, &mut child, &mut streams,
    ).await;
    streams.finish(session, ch);

    // Questions nobody answered can no longer be answered.
    let expired: Vec<Value> = session
        .turns
        .last_mut()
        .expect("turn")
        .items
        .iter_mut()
        .filter(|x| x["type"] == "question" && x["status"] == "pending")
        .map(|x| {
            x["status"] = "expired".into();
            x.clone()
        })
        .collect();
    for item in expired {
        let _ = ch.send(Event::Item { item });
    }

    // Closing stdin ends the server; give it a moment to finish its files.
    drop(conn);
    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    let stderr = stderr_tail.await.unwrap_or_default();
    let _ = std::fs::remove_dir_all(&tmp);

    match outcome {
        Ok(Some(o)) => Ok(o),
        Ok(None) => {
            let message = if stderr.trim().is_empty() { "codex app-server exited" } else { &stderr };
            Ok(Outcome::failed(message, &prep.api_key))
        }
        Err(e) => Err(e),
    }
}

/// The turn itself. `Ok(None)` means the server went away before the turn
/// finished.
#[allow(clippy::too_many_arguments)]
async fn follow(
    conn: &mut Conn,
    root: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    work: &Path,
    images: &[PathBuf],
    session: &mut store::Session,
    ch: &Channel<Event>,
    stop_rx: &mut oneshot::Receiver<()>,
    answer_rx: &mut mpsc::UnboundedReceiver<Answer>,
    child: &mut tokio::process::Child,
    streams: &mut DeltaStreams,
) -> Result<Option<Outcome>> {
    conn.call("initialize", initialize_params(), &prep.api_key).await?;
    conn.write(&json!({ "method": "initialized" })).await?;

    let text = instructions::for_codex(opts, work, prep, session);
    let (method, params) = thread_request(session.thread_id.as_deref(), &opts.model, work, &text, opts.mode());
    let started = conn.call(method, params, &prep.api_key).await?;
    let thread = started.pointer("/thread/id").and_then(Value::as_str).ok_or_else(|| Error::Other(format!("{method}: no thread id")))?.to_string();
    if protocol::scrub_with_key(&thread, &prep.api_key) != thread {
        return Err(Error::Other("Invalid Codex thread id".into()));
    }
    if session.thread_id.as_deref() != Some(thread.as_str()) {
        session.thread_id = Some(thread.clone());
        store::save_if_present(root, session)?;
    }

    let turn = conn.call("turn/start", turn_params(&thread, &opts.prompt, images, &opts.model, &opts.effort), &prep.api_key).await?;
    let mut turn_id = turn.pointer("/turn/id").and_then(Value::as_str).unwrap_or("").to_string();

    let mut began: HashMap<String, i64> = HashMap::new();
    // When the previous step finished (or the turn began). A reasoning item only
    // starts once its summary does, so thinking is timed from here instead.
    let mut mark = chrono::Utc::now().timestamp_millis();
    // Open questions: request id as the UI knows it -> the JSON-RPC id to answer.
    let mut asking: HashMap<String, Value> = HashMap::new();
    let mut last_error: Option<String> = None;
    let mut kill_at: Option<Instant> = None;
    let mut stopped = false;

    loop {
        let next = match conn.backlog.pop_front() {
            Some(v) => Next::Line(Some(v.to_string())),
            None => tokio::select! {
                _ = &mut *stop_rx, if !stopped => Next::Stop,
                Some(a) = answer_rx.recv() => Next::Answer(a),
                _ = sleep_until(kill_at.unwrap_or_else(Instant::now)), if kill_at.is_some() => Next::Kill,
                line = conn.lines.next_line() => Next::Line(line.ok().flatten()),
            },
        };
        let msg: Value = match next {
            Next::Stop => {
                stopped = true;
                if turn_id.is_empty() {
                    let _ = child.start_kill();
                    return Ok(Some(Outcome::Stopped));
                }
                let _ = conn.request("turn/interrupt", json!({ "threadId": thread, "turnId": turn_id })).await;
                kill_at = Some(Instant::now() + STOP_GRACE);
                continue;
            }
            Next::Kill => {
                let _ = child.start_kill();
                return Ok(Some(Outcome::Stopped));
            }
            Next::Answer((request, answers)) => {
                if let Some(rpc_id) = asking.remove(&request) {
                    conn.write(&json!({ "id": rpc_id, "result": answer_result(&answers) })).await?;
                    let items = &mut session.turns.last_mut().expect("turn").items;
                    if let Some(item) = items.iter_mut().find(|x| x["type"] == "question" && x["request"] == request.as_str()) {
                        mark_answered(item, &answers, &prep.api_key);
                        let _ = ch.send(Event::Item { item: item.clone() });
                    }
                    store::save_if_present(root, session)?;
                    mark = chrono::Utc::now().timestamp_millis();
                }
                continue;
            }
            Next::Line(None) => return Ok(if stopped { Some(Outcome::Stopped) } else { None }),
            Next::Line(Some(line)) => match serde_json::from_str(&line) {
                Ok(v) => v,
                Err(_) => continue,
            },
        };

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let p = msg.get("params").cloned().unwrap_or(Value::Null);
        if let Some(rpc_id) = msg.get("id").cloned() {
            if method.is_empty() {
                continue; // a response, e.g. to turn/interrupt
            }
            if method == "item/tool/requestUserInput" {
                if opts.clarify == Some(false) {
                    conn.write(&json!({
                        "id": rpc_id,
                        "error": {
                            "code": -32601,
                            "message": "Direct execution mode is active: choose the most reasonable default and proceed without asking the user"
                        }
                    })).await?;
                    continue;
                }
                let item = match register_question(&mut asking, rpc_id.clone(), &p) {
                    Ok(item) => item,
                    Err(error) => {
                        conn.write(&json!({"id":rpc_id,"error":{"code":-32602,"message":error.to_string()}})).await?;
                        continue;
                    }
                };
                emit_with_key(session, ch, item, &prep.api_key);
                store::save_if_present(root, session)?;
            } else {
                // Never grant a request without a supported, exact consent exchange.
                if matches!(method, "item/commandExecution/requestApproval" | "item/fileChange/requestApproval") {
                    conn.write(&json!({"id":rpc_id,"result":{"decision":"decline"}})).await?;
                    continue;
                }
                conn.write(&json!({ "id": rpc_id, "error": { "code": -32601, "message": format!("{method} is not supported by Cloudborne") } })).await?;
            }
            continue;
        }

        match method {
            "thread/tokenUsage/updated" | "thread/token_usage/updated" => {
                if let Some(round) = parse_usage(&p) {
                    session.turns.last_mut().expect("turn").usage = Some(round.clone());
                    let _ = ch.send(Event::Usage { usage: round });
                    store::save_if_present(root, session)?;
                }
            }
            "turn/started" => {
                if let Some(id) = p.pointer("/turn/id").and_then(Value::as_str) {
                    turn_id = id.to_string();
                }
            }
            "item/started" => {
                let item = &p["item"];
                if let (Some(id), Some(at)) = (item.get("id").and_then(Value::as_str), p.get("startedAtMs").and_then(Value::as_i64)) {
                    began.insert(id.to_string(), at);
                }
                if let Some(v) = convert(item, false, None) {
                    streams.start(session, ch, v, &prep.api_key);
                }
            }
            "item/completed" => {
                let item = &p["item"];
                let done = p.get("completedAtMs").and_then(Value::as_i64);
                let start = item.get("id").and_then(Value::as_str).and_then(|id| began.get(id).copied());
                let start = if item["type"] == "reasoning" { Some(start.map_or(mark, |s| s.min(mark))) } else { start };
                let ms = start.zip(done).map(|(a, b)| {
                    let elapsed = (b - a).max(0);
                    if item["type"] == "reasoning"
                        && item["summary"].as_array().is_some_and(|parts| !parts.is_empty())
                    {
                        elapsed.max(1)
                    } else {
                        elapsed
                    }
                });
                streams.complete(session, ch, item, ms, &prep.api_key);
                if let Some(done) = done {
                    mark = done;
                }
            }
            "item/agentMessage/delta" | "item/reasoning/summaryTextDelta"
            | "item/commandExecution/outputDelta" | "item/reasoning/summaryPartAdded" => {
                let id = p["itemId"].as_str().unwrap_or("");
                let mut delta = p["delta"].as_str().unwrap_or("");
                let kind = match method {
                    "item/agentMessage/delta" => "agent_message",
                    "item/commandExecution/outputDelta" => "command_execution",
                    "item/reasoning/summaryPartAdded" => {
                        if p["summaryIndex"].as_i64().unwrap_or(0) == 0 {
                            continue;
                        }
                        delta = "\n\n";
                        "reasoning"
                    }
                    _ => "reasoning",
                };
                streams.append(session, ch, id, kind, delta, &prep.api_key);
            }
            "turn/plan/updated" => {
                let turn = p["turnId"].as_str().unwrap_or(&turn_id).to_string();
                emit_with_key(session, ch, plan_item(&turn, &p["plan"]), &prep.api_key);
            }
            "error" => {
                if p["willRetry"].as_bool() != Some(true) {
                    if let Some(m) = p.pointer("/error/message").and_then(Value::as_str) {
                        last_error = Some(protocol::scrub_with_key(m, &prep.api_key));
                    }
                }
            }
            "turn/completed" => {
                let t = &p["turn"];
                if let Some(round) = parse_usage(t).or_else(|| parse_usage(&p)) {
                    session.turns.last_mut().expect("turn").usage = Some(round.clone());
                    let _ = ch.send(Event::Usage { usage: round });
                }
                return Ok(Some(match t["status"].as_str().unwrap_or("") {
                    "completed" => Outcome::Done,
                    "interrupted" => Outcome::Stopped,
                    _ if stopped => Outcome::Stopped,
                    _ => {
                        let m = t.pointer("/error/message").and_then(Value::as_str).map(str::to_string).or(last_error).unwrap_or_else(|| "turn failed".into());
                        Outcome::failed(&m, &prep.api_key)
                    }
                }));
            }
            _ => {}
        }
    }
}

fn parse_usage(v: &Value) -> Option<store::TurnUsage> {
    let u = v.get("tokenUsage").or_else(|| v.get("token_usage")).or_else(|| v.get("usage"))?;
    let total = u.get("total").filter(|v| v.is_object()).unwrap_or(u);
    let last = u.get("last").filter(|v| v.is_object()).unwrap_or(total);
    let number = |obj: &Value, names: &[&str]| names.iter().find_map(|name| obj.get(*name).and_then(Value::as_u64)).unwrap_or(0);
    let input = number(total, &["inputTokens", "input_tokens", "prompt_tokens"]);
    let output = number(total, &["outputTokens", "output_tokens", "completion_tokens"]);
    let cache_read = number(total, &["cachedInputTokens", "cache_read_input_tokens", "cached_tokens"]);
    let cache_creation = number(total, &["cacheCreationInputTokens", "cache_creation_input_tokens"]);
    let reasoning = number(total, &["reasoningOutputTokens", "reasoning_tokens", "reasoningTokens"]);
    let last_input = number(last, &["inputTokens", "input_tokens", "prompt_tokens"]);
    let last_output = number(last, &["outputTokens", "output_tokens", "completion_tokens"]);
    Some(store::TurnUsage {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_creation,
        reasoning_tokens: reasoning,
        context_tokens: last_input.saturating_add(last_output),
        cost_usd: u.get("cost_usd").and_then(Value::as_f64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_and_events() -> (store::Session, Channel<Event>, mpsc::UnboundedReceiver<Value>) {
        let session = serde_json::from_value(json!({
            "id":uuid::Uuid::new_v4().to_string(), "title":"test", "updated_at":0,
            "turns":[{"prompt":"test","status":"running"}]
        })).unwrap();
        let (sender, events) = mpsc::unbounded_channel();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            sender.send(serde_json::from_str(&raw).unwrap()).unwrap();
            Ok(())
        });
        (session, ch, events)
    }

    fn saved_json(session: &store::Session) -> String {
        let tmp = tempfile::tempdir().unwrap();
        store::save(tmp.path(), session).unwrap();
        std::fs::read_to_string(tmp.path().join("sessions").join(format!("{}.json", session.id))).unwrap()
    }

    #[test]
    fn codex_deltas_and_items_match_redacted_ipc_and_disk_even_without_completion() {
        let (mut session, ch, mut events) = session_and_events();
        let key = "cb_dt_LITERAL";
        let mut streams = DeltaStreams::default();
        let command = convert(&json!({
            "id":"cmd", "type":"commandExecution", "command":"echo cb_dt_COMMAND xcb_dt_LITERAL",
            "aggregatedOutput":"cb_d"
        }), false, None).unwrap();
        streams.start(&mut session, &ch, command, key);
        streams.append(&mut session, &ch, "cmd", "command_execution", "t_SECRET abc", key);
        for part in ["ccb_dt_", "TEST_ONLY ssk-", "123456 xcb_", "dt_LITERAL success"] {
            streams.append(&mut session, &ch, "msg", "agent_message", part, key);
        }
        for ch_in in "cb_dt_HIDDEN.1 final c".chars() {
            streams.append(&mut session, &ch, "why", "reasoning", &ch_in.to_string(), key);
        }
        streams.complete(&mut session, &ch, &json!({"id":"msg", "type":"agentMessage"}), None, key);
        streams.finish(&mut session, &ch);
        let mut deltas = BTreeMap::<String, String>::new();
        while let Ok(event) = events.try_recv() {
            assert!(!event.to_string().contains("cb_dt_"));
            if event["type"] == "delta" {
                let id = event["id"].as_str().unwrap().to_owned();
                deltas.entry(id).or_default().push_str(event["text"].as_str().unwrap());
            } else if event["item"]["id"] == "msg" {
                assert_eq!(event["item"]["status"], "completed");
                assert_eq!(event["item"]["text"], "c[redacted] s[redacted] x[redacted] success");
            } else {
                assert_eq!(event["item"]["command"], "echo [redacted] x[redacted]");
                assert_eq!(event["item"]["aggregated_output"], "");
            }
        }
        assert_eq!(deltas["cmd"], "[redacted] abc");
        assert_eq!(deltas["msg"], "c[redacted] s[redacted] x[redacted] success");
        assert_eq!(deltas["why"], "[redacted] final c");
        assert_eq!(session.turns[0].items.iter().find(|v| v["id"] == "msg").unwrap()["status"], "completed");
        let raw = saved_json(&session);
        for forbidden in ["cb_dt_", "sk-", "COMMAND", "SECRET", "TEST_ONLY", "123456", "LITERAL", "HIDDEN"] {
            assert!(!raw.contains(forbidden));
        }
        let persisted: Value = serde_json::from_str(&raw).unwrap();
        for item in persisted["turns"][0]["items"].as_array().unwrap() {
            let field = DeltaStreams::field(item["type"].as_str().unwrap());
            assert_eq!(item[field], deltas[item["id"].as_str().unwrap()]);
        }
    }

    #[test]
    fn answered_questions_keep_raw_rpc_values_and_scrub_ipc_and_disk() {
        let (mut session, ch, mut events) = session_and_events();
        let key = "cb_dt_LITERAL";
        let question = question_item("7", &json!({"questions":[
            {"id":"choice","question":"Choose cb_dt_QUESTION"},
            {"id":"pin","question":"PIN?","isSecret":true}
        ]})).unwrap();
        emit_with_key(&mut session, &ch, question, key);
        let answers = BTreeMap::from([
            ("choice".into(), vec!["ok cb_dt_ANSWER xcb_dt_LITERAL".into()]),
            ("pin".into(), vec!["private".into()]),
        ]);
        let item = &mut session.turns[0].items[0];
        mark_answered(item, &answers, key);
        ch.send(Event::Item { item: item.clone() }).unwrap();
        let rpc = answer_result(&answers);
        assert_eq!(rpc["answers"]["choice"]["answers"][0], "ok cb_dt_ANSWER xcb_dt_LITERAL");
        assert_eq!(rpc["answers"]["pin"]["answers"][0], "private");
        let pending = events.try_recv().unwrap();
        let answered = events.try_recv().unwrap();
        assert_eq!(answered["item"]["answers"]["choice"][0], "ok [redacted] x[redacted]");
        assert_eq!(answered["item"], session.turns[0].items[0]);
        for output in [pending.to_string(), answered.to_string(), saved_json(&session)] {
            assert!(!output.contains("cb_dt_") && !output.contains("private"));
        }
    }

    #[test]
    fn concurrent_secret_rpc_ids_use_distinct_local_request_uuids() {
        let (mut session, ch, mut events) = session_and_events();
        let mut asking = HashMap::new();
        let params1 = json!({"itemId":"sk-first","questions":[{"id":"q","question":"Pick one"}]});
        let params2 = json!({"itemId":"sk-second","questions":[{"id":"q","question":"Pick two"}]});
        let first = register_question(&mut asking, json!("sk-first"), &params1).unwrap();
        let second = register_question(&mut asking, json!("sk-second"), &params2).unwrap();
        let req1 = first["request"].as_str().unwrap().to_owned();
        let req2 = second["request"].as_str().unwrap().to_owned();
        assert_ne!(req1, req2);
        assert_ne!(first["id"], second["id"]);
        emit_with_key(&mut session, &ch, first, "cb_dt_LITERAL");
        emit_with_key(&mut session, &ch, second, "cb_dt_LITERAL");
        assert_eq!(session.turns[0].items.len(), 2, "distinct question cards must not overwrite each other");
        assert_ne!(session.turns[0].items[0]["id"], session.turns[0].items[1]["id"]);
        while let Ok(ev) = events.try_recv() {
            let line = ev.to_string();
            for forbidden in ["sk-first", "sk-second"] {
                assert!(!line.contains(forbidden), "leaked {forbidden} in {line}");
            }
        }
        let raw = saved_json(&session);
        for forbidden in ["sk-first", "sk-second"] {
            assert!(!raw.contains(forbidden), "leaked {forbidden} in saved session");
        }
        let persisted: Value = serde_json::from_str(&raw).unwrap();
        let saved_items = persisted["turns"][0]["items"].as_array().unwrap();
        assert_eq!(saved_items.len(), 2);
        assert_ne!(saved_items[0]["id"], saved_items[1]["id"]);
        assert_eq!(asking.len(), 2);
        assert_eq!(asking.remove(&req1), Some(json!("sk-first")));
        assert_eq!(asking.remove(&req2), Some(json!("sk-second")));
    }

    #[test]
    fn metadata_only_command_completion_preserves_command_and_output() {
        let (mut session, ch, mut events) = session_and_events();
        let key = "cb_dt_LITERAL";
        let mut streams = DeltaStreams::default();
        let started = convert(&json!({
            "id": "cmd-meta",
            "type": "commandExecution",
            "command": "echo cb_dt_SECRET; pwd",
            "aggregatedOutput": "",
            "status": "inProgress"
        }), false, None).unwrap();
        streams.start(&mut session, &ch, started, key);
        streams.append(&mut session, &ch, "cmd-meta", "command_execution", "ok ", key);
        streams.append(&mut session, &ch, "cmd-meta", "command_execution", "success", key);
        streams.complete(&mut session, &ch, &json!({
            "id": "cmd-meta",
            "type": "commandExecution",
            "status": "completed",
            "exitCode": 0
        }), None, key);
        let item = session.turns[0].items.iter().find(|v| v["id"] == "cmd-meta").unwrap();
        assert_eq!(item["command"], "echo [redacted]; pwd");
        assert_eq!(item["aggregated_output"], "ok success");
        assert_eq!(item["exit_code"], 0);
        assert_eq!(item["status"], "completed");
        while let Ok(ev) = events.try_recv() {
            assert!(!ev.to_string().contains("cb_dt_SECRET"));
        }
        let raw = saved_json(&session);
        assert!(raw.contains("echo [redacted]; pwd") && !raw.contains("cb_dt_SECRET"));
    }

    #[tokio::test]
    async fn codex_rpc_stderr_and_turn_failures_redact_ipc_and_saved_json() {
        let key = "cb_dt_LITERAL";
        let raw = "HTTP 401 cb_dt_OTHER sk-TEST xcb_dt_LITERAL";
        let error = rpc_result(&json!({"error":{"message":raw}}), key).unwrap_err();
        assert!(!error.to_string().contains("cb_dt_"));
        let stderr = super::super::tail(raw.as_bytes()).await;
        for outcome in [
            Outcome::failed(&error.to_string(), key),
            Outcome::failed(&stderr, key),
            Outcome::Failed("auth", raw.into()),
        ] {
            let (mut session, ch, mut events) = session_and_events();
            let event = super::super::finish_turn(&mut session.turns[0], outcome, key);
            ch.send(event).unwrap();
            let failure = events.try_recv().unwrap();
            assert_eq!(failure["kind"], "auth");
            assert_eq!(failure["message"], session.turns[0].failure.as_ref().unwrap().message);
            for output in [failure.to_string(), saved_json(&session)] {
                assert!(output.contains("HTTP 401 [redacted] [redacted] x[redacted]"));
                assert!(!output.contains("cb_dt_") && !output.contains("sk-"));
            }
        }
    }

    #[test]
    fn converts_items_to_the_exec_shape() {
        let msg = convert(&json!({"type": "agentMessage", "id": "m1", "text": "hi", "phase": null}), true, None).unwrap();
        assert_eq!(msg, json!({"id": "m1", "type": "agent_message", "text": "hi", "status": "completed"}));

        let r = convert(&json!({"type": "reasoning", "id": "r1", "summary": ["**One**", "Two"], "content": []}), true, Some(1400)).unwrap();
        assert_eq!(r, json!({"id": "r1", "type": "reasoning", "text": "**One**\n\nTwo", "status": "completed", "duration_ms": 1400}));
        let live = convert(&json!({"type": "reasoning", "id": "r2"}), false, None).unwrap();
        assert_eq!(live["status"], "in_progress");
        assert_eq!(live["text"], "");

        let c = convert(
            &json!({"type": "commandExecution", "id": "c1", "command": "ls", "cwd": "/", "commandActions": [], "status": "inProgress", "aggregatedOutput": null, "exitCode": null}),
            false,
            None,
        )
        .unwrap();
        assert_eq!(c, json!({"id": "c1", "type": "command_execution", "command": "ls", "aggregated_output": "", "exit_code": null, "status": "in_progress"}));

        let f = convert(
            &json!({"type": "fileChange", "id": "f1", "status": "completed", "changes": [{"path": "/a", "diff": "+x", "additions": 1, "deletions": 0, "kind": {"type": "add"}}, {"path": "/b", "diff": "", "kind": {"type": "update", "move_path": null}}]}),
            true,
            None,
        )
        .unwrap();
        assert_eq!(f["changes"], json!([{"path": "/a", "kind": "add", "diff": "+x", "additions": 1, "deletions": 0}, {"path": "/b", "kind": "update"}]));
        assert_eq!(f["status"], "completed");
        let derived = convert(&json!({"type":"fileChange","id":"f2","changes":[{"path":"/c","diff":"--- a/c\n+++ b/c\n-old\n+new\n context"}]}), true, None).unwrap();
        assert_eq!(derived["changes"][0]["additions"], 1);
        assert_eq!(derived["changes"][0]["deletions"], 1);

        assert_eq!(convert(&json!({"type": "webSearch", "id": "w", "query": "q"}), true, None).unwrap()["query"], "q");
        assert_eq!(convert(&json!({"type": "mcpToolCall", "id": "t", "server": "s", "tool": "x", "status": "failed", "arguments": {}}), true, None).unwrap()["status"], "failed");
        assert!(convert(&json!({"type": "userMessage", "id": "u", "content": []}), true, None).is_none());
    }

    #[test]
    fn parse_usage_uses_cumulative_openai_totals_without_double_counting_cache() {
        let first = parse_usage(&json!({"tokenUsage":{"total":{"inputTokens":100,"cachedInputTokens":40,"outputTokens":20,"reasoningOutputTokens":5},"last":{"inputTokens":30,"outputTokens":7}}})).unwrap();
        let second = parse_usage(&json!({"tokenUsage":{"total":{"inputTokens":120,"cachedInputTokens":50,"outputTokens":25,"reasoningOutputTokens":8},"last":{"inputTokens":20,"outputTokens":5}}})).unwrap();
        assert_eq!(first.input_tokens, 100);
        assert_eq!(first.cache_read_tokens, 40);
        assert_eq!(first.context_tokens, 37);
        assert_eq!(second.input_tokens, 120);
        assert_eq!(second.context_tokens, 25);
    }

    #[test]
    fn plan_becomes_a_checklist() {
        let v = plan_item("t1", &json!([{"step": "Read", "status": "completed"}, {"step": "Fix", "status": "inProgress"}]));
        assert_eq!(v, json!({"id": "plan-t1", "type": "todo_list", "items": [{"text": "Read", "completed": true}, {"text": "Fix", "completed": false}]}));
    }

    #[test]
    fn question_options_normalize_strings_and_reject_malformed_choices() {
        let item = |options: Value| question_item("7", &json!({"questions":[
            {"id":"layout","question":"Layout?","options":options}
        ]}));
        let choices = json!(["单栏", {"label":"双栏","description":"并排显示"}]);
        assert_eq!(item(choices).unwrap()["questions"][0]["options"],
            json!([{"label":"单栏"},{"label":"双栏","description":"并排显示"}]));
        assert!(item(json!("单栏")).is_err());
        for bad in [json!({}), json!({"label":1}), json!({"label":" "}), json!(""),
            json!({"label":"A","description":false}), json!(null), json!(42)] {
            assert!(item(json!(["OK", bad])).is_err(), "{bad}");
        }
    }

    #[test]
    fn questions_hide_secret_answers() {
        let params = json!({"itemId": "call_1", "threadId": "t", "turnId": "u", "isBlocking": true, "questions": [
            {"id": "dir", "header": "Project", "question": "Which one?", "options": [{"label": "A (Recommended)", "description": "a"}]},
            {"id": "pin", "header": "PIN", "question": "Code?", "isSecret": true, "options": null}
        ]});
        let mut item = question_item("7", &params).unwrap();
        assert_eq!(item["id"], "call_1");
        assert_eq!(item["request"], "7");
        assert_eq!(item["status"], "pending");
        let answers = BTreeMap::from([("dir".to_string(), vec!["A (Recommended)".to_string()]), ("pin".to_string(), vec!["1234".to_string()])]);
        mark_answered(&mut item, &answers, "");
        assert_eq!(item["status"], "answered");
        assert_eq!(item["answers"]["dir"], json!(["A (Recommended)"]));
        assert_ne!(item["answers"]["pin"], json!(["1234"]));
        // The model still gets the real answer.
        assert_eq!(answer_result(&answers), json!({"answers": {"dir": {"answers": ["A (Recommended)"]}, "pin": {"answers": ["1234"]}}}));
    }

    /// End to end against a fake upstream: `CLOUDBORNE_TEST_CODEX` is the
    /// Codex binary, `CLOUDBORNE_TEST_UPSTREAM` the origin of a mock that
    /// streams reasoning, asks one question when it can, then answers, and
    /// stalls on a prompt containing SLOW. The first turn runs through exec so
    /// the test also shows exec threads resume under app-server.
    #[test]
    #[ignore]
    fn drives_turns_against_a_mock_upstream() {
        use std::sync::{Arc, Mutex};
        let bin = PathBuf::from(std::env::var("CLOUDBORNE_TEST_CODEX").expect("CLOUDBORNE_TEST_CODEX"));
        let origin = std::env::var("CLOUDBORNE_TEST_UPSTREAM").expect("CLOUDBORNE_TEST_UPSTREAM");
        let root = tempfile::tempdir().unwrap();
        let prep = Prepared { network: Default::default(), http: reqwest::Client::new(), vendor: "openai".into(), api_key: "sk-mock".into(), owner: store::Owner { account_id: 3, origin }, agent_pat: None, gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default() };
        let id = uuid::Uuid::new_v4().to_string();
        let mut session = store::Session { id: id.clone(), title: "t".into(), updated_at: 0, account_id: Some(prep.owner.account_id), origin: Some(prep.owner.origin.clone()), credential_kind: None, credential_key_id: None, thread_id: None, turns: vec![], pinned: false, archived: false, workdir: None, base_workdir: None, worktree_branch: None, harness: None, model: None, workdir_is_scratch: false, compacted_summary: None, compacted_through_turn: None };
        store::save(root.path(), &session).unwrap();
        let opts = |prompt: &str| SendOptions {
            session: id.clone(),
            prompt: prompt.into(),
            images: vec![], attachments: vec![],
            model: "gpt-5.6-sol".into(),
            effort: "low".into(),
            lang: "zh-CN".into(),
            harness: None, workdir: None, use_worktree: None, clarify: None, permission_mode: None, credential: None,
        };
        let push = |s: &mut store::Session, prompt: &str| {
            s.turns.push(store::Turn { prompt: prompt.into(), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: "running".into(), failure: None, usage: None })
        };
        let events: Arc<Mutex<Vec<Value>>> = Arc::default();

        tauri::async_runtime::block_on(async {
            // Turn 1 through exec, which starts the thread.
            push(&mut session, "hello");
            let (_stop, stop_rx) = oneshot::channel();
            let ch = Channel::new(|_| Ok(()));
            let o = super::super::drive_exec(root.path(), &bin, &opts("hello"), &prep, &mut session, &ch, stop_rx).await.unwrap();
            assert!(matches!(o, Outcome::Done));
            let thread = session.thread_id.clone().expect("exec started a thread");

            // Turn 2 resumes it through app-server; the mock asks, the test answers.
            push(&mut session, "fix it");
            let (answer_tx, answer_rx) = mpsc::unbounded_channel::<Answer>();
            let seen = events.clone();
            let ch = Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Json(s) = body else { return Ok(()) };
                let v: Value = serde_json::from_str(&s).unwrap();
                if v.pointer("/item/type") == Some(&json!("question")) && v.pointer("/item/status") == Some(&json!("pending")) {
                    let request = v.pointer("/item/request").and_then(Value::as_str).unwrap().to_string();
                    let qid = v.pointer("/item/questions/0/id").and_then(Value::as_str).unwrap().to_string();
                    answer_tx.send((request, BTreeMap::from([(qid, vec!["B".to_string()])]))).unwrap();
                }
                seen.lock().unwrap().push(v);
                Ok(())
            });
            let (_stop, stop_rx) = oneshot::channel();
            let o = drive(root.path(), &bin, &opts("fix it"), &prep, &mut session, &ch, stop_rx, answer_rx).await.unwrap();
            assert!(matches!(o, Outcome::Done), "turn 2 did not finish");
            assert_eq!(session.thread_id.as_deref(), Some(thread.as_str()), "app-server resumed the exec thread");

            let items = &session.turns[1].items;
            let kind = |t: &str| items.iter().filter(|x| x["type"] == t).cloned().collect::<Vec<_>>();
            let q = &kind("question")[0];
            assert_eq!(q["status"], "answered");
            assert_eq!(q["answers"], json!({ q["questions"][0]["id"].as_str().unwrap(): ["B"] }));
            let r = kind("reasoning");
            assert!(r.iter().all(|x| x["status"] == "completed" && x["duration_ms"].is_i64()), "{r:?}");
            assert!(r[0]["text"].as_str().unwrap().contains("Checking the setup"));
            let m = kind("agent_message");
            assert_eq!(m.last().unwrap()["text"], "Answer received, carrying on.");
            let ev = events.lock().unwrap().clone();
            let deltas = |t: &str| ev.iter().filter(|e| e["type"] == "delta" && e["item_type"] == t).count();
            assert!(deltas("reasoning") >= 3 && deltas("agent_message") >= 3, "deltas streamed");

            // Turn 3: Stop while the reply stalls ends the turn as stopped.
            push(&mut session, "SLOW please");
            let (_answer_tx, answer_rx) = mpsc::unbounded_channel::<Answer>();
            let (stop_tx, stop_rx) = oneshot::channel();
            let stop_tx = Mutex::new(Some(stop_tx));
            let ch = Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Json(s) = body else { return Ok(()) };
                if s.contains("\"agent_message\"") && s.contains("\"delta\"") {
                    if let Some(tx) = stop_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
                Ok(())
            });
            let started = std::time::Instant::now();
            let o = drive(root.path(), &bin, &opts("SLOW please"), &prep, &mut session, &ch, stop_rx, answer_rx).await.unwrap();
            assert!(matches!(o, Outcome::Stopped));
            assert!(started.elapsed() < Duration::from_secs(10), "stop took {:?}", started.elapsed());
        });
    }

    /// One real turn through the relay, for live checks with a capped
    /// temporary key: `CLOUDBORNE_TEST_CODEX`, `CLOUDBORNE_TEST_UPSTREAM`,
    /// `CLOUDBORNE_TEST_KEY`, `CLOUDBORNE_TEST_MODEL`. The prompt asks the
    /// agent to ask one question and to touch nothing; the test answers with
    /// the first option and prints what came back (never the key).
    #[test]
    #[ignore]
    fn live_turn_through_the_relay() {
        use std::sync::{Arc, Mutex};
        let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}"));
        let bin = PathBuf::from(env("CLOUDBORNE_TEST_CODEX"));
        let prep = Prepared { network: Default::default(), http: reqwest::Client::new(), vendor: "openai".into(), api_key: env("CLOUDBORNE_TEST_KEY"), owner: store::Owner { account_id: 3, origin: env("CLOUDBORNE_TEST_UPSTREAM") }, agent_pat: None, gateway_session: None, inference_origin: String::new(), wire_override: None, credential: crate::agent::CredentialSelection::default() };
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        // Built from JSON so the test does not depend on every field Session has.
        let mut session: store::Session = serde_json::from_value(json!({ "id": id, "title": "t", "updated_at": 0 })).unwrap();
        store::save(root.path(), &session).unwrap();
        let prompt = "我想把 Claude Code 接到 Cloudborne。不要读取或修改任何文件，也不要运行任何命令。\
                      请先用提问工具问我一个问题，确认我想用哪种方式接入（例如桌面客户端一键连接，或手动改配置），\
                      等我回答后，再用两三句话告诉我下一步怎么做。";
        let opts = SendOptions {
            session: id,
            prompt: prompt.into(),
            images: vec![], attachments: vec![],
            model: env("CLOUDBORNE_TEST_MODEL"),
            effort: "medium".into(),
            lang: "zh-CN".into(),
            harness: None, workdir: None, use_worktree: None, clarify: None, permission_mode: None, credential: None,
        };
        session.turns.push(store::Turn { prompt: prompt.into(), images: vec![], attachments: vec![], model: None, workspace_changed: Some(false), items: vec![], status: "running".into(), failure: None, usage: None });
        let events: Arc<Mutex<Vec<Value>>> = Arc::default();
        let (answer_tx, answer_rx) = mpsc::unbounded_channel::<Answer>();
        let seen = events.clone();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(s) = body else { return Ok(()) };
            let v: Value = serde_json::from_str(&s).unwrap();
            if v.pointer("/item/type") == Some(&json!("question")) && v.pointer("/item/status") == Some(&json!("pending")) {
                let request = v.pointer("/item/request").and_then(Value::as_str).unwrap().to_string();
                let answers = v.pointer("/item/questions").and_then(Value::as_array).unwrap().iter().map(|q| {
                    let pick = q.pointer("/options/0/label").and_then(Value::as_str).unwrap_or("桌面客户端一键连接");
                    (q["id"].as_str().unwrap().to_string(), vec![pick.to_string()])
                });
                answer_tx.send((request, answers.collect())).unwrap();
            }
            seen.lock().unwrap().push(v);
            Ok(())
        });
        let (_stop, stop_rx) = oneshot::channel();
        let started = std::time::Instant::now();
        let outcome = tauri::async_runtime::block_on(drive(root.path(), &bin, &opts, &prep, &mut session, &ch, stop_rx, answer_rx)).unwrap();
        let ev = events.lock().unwrap().clone();
        let deltas = |t: &str| ev.iter().filter(|e| e["type"] == "delta" && e["item_type"] == t).count();
        let items = &session.turns[0].items;
        let summary = json!({
            "outcome": match &outcome { Outcome::Done => "done".to_string(), Outcome::Stopped => "stopped".into(), Outcome::Failed(k, m) => format!("failed {k}: {}", m.chars().take(300).collect::<String>()) },
            "seconds": started.elapsed().as_secs(),
            "items": items.iter().map(|x| x["type"].clone()).collect::<Vec<_>>(),
            "reasoning": items.iter().filter(|x| x["type"] == "reasoning").map(|x| json!({ "chars": x["text"].as_str().map(|s| s.chars().count()), "status": x["status"], "duration_ms": x["duration_ms"], "head": x["text"].as_str().map(|s| s.chars().take(120).collect::<String>()) })).collect::<Vec<_>>(),
            "questions": items.iter().filter(|x| x["type"] == "question").map(|x| json!({ "status": x["status"], "questions": x["questions"], "answers": x["answers"] })).collect::<Vec<_>>(),
            "commands": items.iter().filter(|x| x["type"] == "command_execution").map(|x| x["command"].clone()).collect::<Vec<_>>(),
            "reply": items.iter().filter(|x| x["type"] == "agent_message").map(|x| x["text"].clone()).collect::<Vec<_>>(),
            "deltas": { "reasoning": deltas("reasoning"), "agent_message": deltas("agent_message") },
        });
        println!("LIVE_RESULT {}", serde_json::to_string(&summary).unwrap());
    }

    #[test]
    fn requests_have_the_shapes_app_server_expects() {
        for (mode, policy) in [(super::super::PermissionMode::Ask, "on-request"), (super::super::PermissionMode::Workspace,"never")] {
            let (_, p) = thread_request(None, "test", Path::new("."), "", mode);
            assert_eq!(p["approvalPolicy"], policy);
            assert_eq!(p["sandbox"], "workspace-write");
        }
        let (m, p) = thread_request(None, "gpt-x", Path::new("/home/u"), "be nice", super::super::PermissionMode::Full);
        assert_eq!(m, "thread/start");
        assert_eq!(p, json!({"model": "gpt-x", "cwd": "/home/u", "approvalPolicy": "never", "sandbox": "danger-full-access", "developerInstructions": "be nice"}));
        let (m, p) = thread_request(Some("th"), "gpt-x", Path::new("/home/u"), "be nice", super::super::PermissionMode::Full);
        assert_eq!(m, "thread/resume");
        assert_eq!(p["threadId"], "th");

        let t = turn_params("th", "hello", &[PathBuf::from("/tmp/0.png")], "gpt-x", "high");
        assert_eq!(t["summary"], "auto");
        assert_eq!(t["effort"], "high");
        assert_eq!(t["input"], json!([{"type": "text", "text": "hello", "text_elements": []}, {"type": "localImage", "path": "/tmp/0.png"}]));
        assert_eq!(initialize_params()["capabilities"]["experimentalApi"], true);
    }
}
