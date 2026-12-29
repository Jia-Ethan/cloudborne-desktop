use super::{
    appserver::{self, emit, Answer},
    protocol::{Activity, Call, Wire},
    instructions, store, Drain, Event, Outcome, Prepared, Reservation, SendOptions, SteerOptions,
};
use crate::{
    error::{Error, Result},
    workbench::{self, sensitive},
};
use serde_json::{json, Value};
use futures_util::stream::{self, StreamExt};
use std::path::{Component, Path, PathBuf};
use tauri::ipc::Channel;
use tokio::sync::{mpsc, oneshot};

fn fail(msg: &str) -> Error {
    Error::Other(msg.into())
}
fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}
const TOOL_LIMIT: usize = 64 * 1024;

fn bounded(mut s: String) -> String {
    if s.len() > TOOL_LIMIT {
        s.truncate(s.floor_char_boundary(TOOL_LIMIT));
        s.push_str("\n[truncated]");
    }
    s
}

// Keep tool results valid JSON even when quotes or Unicode make them
// exceed the wire budget. Shorten arrays only between complete records.
fn records(entries: impl IntoIterator<Item = impl serde::Serialize>) -> String {
    let mut out = String::from("[");
    for entry in entries {
        let encoded = json!(entry).to_string();
        if out.len() + encoded.len() + 2 > TOOL_LIMIT {
            break;
        }
        if out.len() > 1 {
            out.push(',');
        }
        out.push_str(&encoded);
    }
    out.push(']');
    out
}

fn window_json(mut window: workbench::LineWindow) -> String {
    if !window.content.is_empty() {
        window.content = window.content.lines().enumerate()
            .map(|(i, line)| format!("{}: {}", window.start_line + i, line))
            .collect::<Vec<_>>().join("\n");
    }
    loop {
        let json = json!(window).to_string();
        if json.len() <= TOOL_LIMIT || window.content.is_empty() {
            return json;
        }
        let cut = window.content.floor_char_boundary(window.content.len() / 2);
        let end = window.content[..cut].rfind('\n').filter(|n| *n > 0).unwrap_or(cut);
        window.content.truncate(end);
        window.truncated = true;
        window.end_line = window.start_line - 1 + window.content.lines().count();
    }
}

fn optional_line(args: &Value, name: &str) -> Result<Option<usize>> {
    args.get(name).map(|v| {
        v.as_u64().and_then(|n| usize::try_from(n).ok()).filter(|n| *n > 0)
            .ok_or_else(|| fail("Expected a positive integer line number"))
    }).transpose()
}

// Only an exact absolute reference in the current user's prompt can grant
// access outside the root. Tool output and previous turns never grant it.
fn target(root: &Path, user: &str, path: &str) -> Result<(PathBuf, String)> {
    let p = Path::new(path);
    if sensitive(p) || p.components().any(|c| c == Component::ParentDir) {
        return Err(fail("Restricted project path"));
    }
    if !p.is_absolute() {
        return Ok((root.into(), path.to_owned()));
    }
    if let Ok(rel) = p.strip_prefix(root) {
        return Ok((root.into(), rel.to_string_lossy().into()));
    }
    let explicit = user.split_whitespace()
        .map(|word| word.trim_matches(['"', '\'', '\u{60}', ',', ')', ']']))
        .filter(|word| Path::new(word).is_absolute())
        .filter_map(|word| workbench::directory(word).ok())
        .find(|dir| p.starts_with(dir));
    let exact = explicit.is_some()
        || user.split_whitespace().any(|word| word.trim_matches(['"', '\'', '\u{60}', ',', ')', ']']) == path)
        || ['"', '\'', '\u{60}'].iter().any(|quote| user.contains(&format!("{quote}{path}{quote}")));
    if !exact || p.is_symlink() {
        return Err(fail("Path outside project"));
    }
    if let Some(dir) = explicit {
        let canonical_path = if p.exists() { workbench::strip_windows_verbatim(p.canonicalize().map_err(|e| Error::io(p, e))?) } else { return Err(fail("Path outside project")); };
        if canonical_path != p && p.is_symlink() { return Err(fail("Linked path outside project")); }
        if sensitive(&dir) { return Err(fail("Restricted path")); }
        let rel = canonical_path.strip_prefix(&dir).map_err(|_| fail("Path outside project"))?;
        return Ok((dir, rel.to_string_lossy().into_owned()));
    }
    let parent = p.parent().ok_or_else(|| fail("Missing parent"))?;
    let name = p.file_name().ok_or_else(|| fail("Missing filename"))?;
    let canonical = workbench::project_root(parent)?;
    if canonical != workbench::strip_windows_verbatim(parent.to_owned()) || sensitive(&canonical) {
        return Err(fail("Restricted path"));
    }
    Ok((canonical, name.to_string_lossy().into()))
}

struct Turn<'a> {
    session: &'a mut store::Session,
    activity: Activity<'a>,
    ch: &'a Channel<Event>,
    answers: mpsc::UnboundedReceiver<Answer>,
    work: PathBuf,
    root: &'a Path,
    opts: &'a SendOptions,
    reservation: &'a Reservation,
    prep: &'a Prepared,
    interrupted: Vec<SteerOptions>,
}

impl Turn<'_> {
    fn readonly(name: &str) -> bool {
        matches!(name, "list_files" | "glob" | "grep" | "read_file" | "web_fetch")
    }

    async fn readonly_tool_at(work: &Path, prompt: &str, network: &crate::station::NetworkConfig, name: &str, args_text: &str) -> Result<String> {
    let args: Value = serde_json::from_str(args_text).map_err(|_| fail("Invalid tool arguments"))?;
    if name == "web_fetch" {
        let url = args.get("url").and_then(Value::as_str).ok_or_else(|| fail("Missing URL"))?;
        return workbench::web_fetch(url, network).await;
    }
    let required = |name: &str| args[name].as_str().ok_or_else(|| Error::Other(format!("Missing string {name}")));
    let path = match (name, args.get("path")) {
            ("list_files" | "glob" | "grep", None) => "",
            _ => required("path")?,
        };
    let (base, rel) = target(work, prompt, path)?;
    match name {
            "list_files" => Ok(records(workbench::list(&base, &rel)?.into_iter().filter(|e| !sensitive(Path::new(&e.rel_path))).take(500))),
            "glob" => Ok(records(workbench::glob(&base, &rel, required("pattern")?)?)),
            "grep" => {
                let flag = |name: &str| args.get(name).and_then(Value::as_bool).unwrap_or(false);
                let hits = workbench::grep_ex(&base, &rel, required("query")?, &workbench::GrepOptions {
                    case_sensitive: flag("case_sensitive"), regex: flag("regex"), fixed_strings: flag("fixed_strings"),
                    glob: args.get("glob").and_then(Value::as_str).map(str::to_owned), context_lines: args.get("context_lines").and_then(Value::as_u64).unwrap_or(0) as usize,
                })?;
                Ok(records(hits))
            }
            "read_file" => Ok(window_json(workbench::read_lines(&base, &rel, optional_line(&args, "start_line")?, optional_line(&args, "end_line")?)?)),
            _ => Err(fail("Unknown tool")),
        }
    }

    async fn ask(&mut self, params: Value, command: bool) -> Result<Value> {
        let request = uid();
        let mut item =
            appserver::question_item(&request, &json!({"questions":params["questions"]}))?;
        self.activity.tool("request_user_input", None);
        emit(self.session, self.ch, item.clone());
        loop {
            let answer = tokio::select! {
                biased;
                steers = self.reservation.interrupted() => {
                    self.interrupted = steers;
                    item["status"] = "expired".into();
                    emit(self.session, self.ch, item);
                    return Err(fail("Question interrupted by updated user instructions"));
                }
                answer = self.answers.recv() => answer,
            };
            let (id, answers) = answer.ok_or_else(|| fail("Answer channel closed"))?;
            if id == request {
                appserver::mark_answered(&mut item, &answers);
                let shown = item["answers"].clone();
                // Display the selection live, but never persist or replay terminal consent.
                if command {
                    let _ = self.ch.send(Event::Item { item: item.clone() });
                    item.as_object_mut().unwrap().remove("answers");
                    super::upsert(&mut self.session.turns.last_mut().expect("turn").items, item);
                } else {
                    emit(self.session, self.ch, item);
                }
                return Ok(shown);
    }
    }
    }
    async fn confirm_exec(&mut self, cmd: &str) -> Result<bool> {
        if workbench::is_safe_readonly_command(cmd) { return Ok(true); }
        if self.reservation.exec_allowed() {
            return Ok(true);
        }
        let work = self.work.display();
        let (header, question, options) = if self.opts.lang.starts_with("zh") {
            ("终端命令", format!("允许在 {work} 中以你的账户权限运行这条命令吗？\n{cmd}"), json!([
                {"label":"运行本次","description":"仅允许执行这一条命令"},
                {"label":"本任务始终允许","description":"当前任务内后续命令不再重复询问"},
                {"label":"取消","description":"不执行该命令"}
            ]))
        } else {
            ("Terminal", format!("Run this command with your account permissions in {work}?\n{cmd}"), json!([
                {"label":"Run once","description":"Allow this command once"},
                {"label":"Allow for this task","description":"Allow commands in this task without asking again"},
                {"label":"Cancel","description":"Do not run"}
            ]))
        };
        let answers = self.ask(json!({"questions":[{
            "id":"run","header":header,"question":question,"options":options
        }]}), true).await?;
        let Some([answer]) = answers["run"].as_array().map(Vec::as_slice) else {
            return Ok(false);
        };
        Ok(match answer.as_str().unwrap_or_default() {
            "Run" | "Run once" | "运行本次" => true,
            "Allow for this task" | "本任务始终允许" => self.reservation.allow_task_exec(),
            _ => false,
        })
    }

    async fn tool(&mut self, call: &Call) -> Result<String> {
        if self.opts.clarify == Some(false) && call.name == "request_user_input" {
            return Ok("Direct execution mode is active: choose the most reasonable default and proceed without asking the user".into());
        }
        let args: Value =
            serde_json::from_str(&call.args).map_err(|_| fail("Invalid tool arguments"))?;
        let id = uid();
        match call.name.as_str() {
            "request_user_input" => return Ok(self.ask(args, false).await?.to_string()),
            "exec" | "run_command" | "exec_command" => {
                let cmd = args["command"]
                    .as_str()
                    .or_else(|| args["cmd"].as_str())
                    .ok_or_else(|| fail("Missing command"))?;
                // Only answers to our own command prompt can grant shell access.
                if !self.confirm_exec(cmd).await? {
                    return Ok("User declined command".into());
                }
                self.activity.tool(&call.name, Some(cmd));
                let mut item = json!({"id":id,"type":"command_execution","command":cmd,"status":"in_progress","aggregated_output":""});
                emit(self.session, self.ch, item.clone());
                let cwd = args.get("cwd").and_then(Value::as_str);
                let timeout_secs = args.get("timeout_secs").and_then(Value::as_u64).map(|n| n.clamp(5, 600));
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();
                let work = self.work.clone();
                let command = cmd.to_owned();
                let cwd = cwd.map(str::to_owned);
                let exec = workbench::exec_streaming(&work, &command, timeout_secs, cwd.as_deref(), move |chunk| {
                    let _ = tx.send(chunk);
                });
                tokio::pin!(exec);
                let mut streamed = String::new();
                let result = loop {
                    tokio::select! {
                        biased;
                        steers = self.reservation.interrupted() => {
                            self.interrupted = steers;
                            break Err(fail("Command interrupted by updated user instructions"));
                        }
                        chunk = rx.recv() => {
                            if let Some(chunk) = chunk {
                                streamed.push_str(&chunk);
                                appserver::append(self.session, self.ch, &id, "command_execution", "aggregated_output", &chunk);
                            }
                        }
                        joined = &mut exec => {
                            break joined;
                        }
                    }
                };
                let (code, out) = match result {
                    Ok(r) => (r.exit_code, bounded(format!("{}{}", streamed, r.stderr))),
                    Err(e) => (-1, e.to_string()),
                };
                item["aggregated_output"] = json!(out);
                item["exit_code"] = json!(code);
                item["status"] = json!(if code == 0 { "completed" } else { "failed" });
                emit(self.session, self.ch, item);
                return Ok(json!({"exit_code":code,"output":out}).to_string());
            }
            "todo_write" => {
                let raw = args.get("items").or_else(|| args.get("todos")).cloned().unwrap_or_else(|| json!([]));
                let items = raw.as_array().ok_or_else(|| fail("items must be an array"))?.iter().map(|item| {
                    let text = item.get("text").and_then(Value::as_str).ok_or_else(|| fail("todo text must be a string"))?;
                    let completed = item.get("completed").and_then(Value::as_bool).ok_or_else(|| fail("todo completed must be a boolean"))?;
                    Ok(json!({"text":text,"completed":completed}))
                }).collect::<Result<Vec<_>>>()?;
                let output = json!({"id":format!("plan-{}", self.session.turns.len()),"type":"todo_list","items":items});
                emit(self.session, self.ch, output.clone());
                return Ok(output.to_string());
            }
            "web_fetch" => {
                let url = args.get("url").and_then(Value::as_str).ok_or_else(|| fail("Missing URL"))?;
                let output = workbench::web_fetch(url, &self.prep.network).await?;
                emit(self.session, self.ch, json!({"id":id,"type":"web_search","query":url}));
                return Ok(output);
            }
            "set_workspace" => {
                let requested = args.get("path").and_then(Value::as_str).map(str::trim).filter(|p| !p.is_empty());
                let (header, question, options) = if self.opts.lang.starts_with("zh") {
                    let question = requested.map_or_else(
                        || "要为这个会话打开项目目录吗？".to_owned(),
                        |path| format!("要切换工作区到 {path} 吗？"),
                    );
                    ("工作区".to_owned(), question, json!([
                        {"label": requested.map_or("选择项目目录", |_| "确认切换"), "description":"更新这个会话的工作区"},
                        {"label":"取消", "description":"保持当前工作区"}
                    ]))
                } else {
                    let question = requested.map_or_else(
                        || "Open a project folder for this session?".to_owned(),
                        |path| format!("Switch the workspace to {path}?"),
                    );
                    ("Workspace".to_owned(), question, json!([
                        {"label": requested.map_or("Choose project folder", |_| "Confirm switch"), "description":"Update this session's workspace"},
                        {"label":"Cancel", "description":"Keep the current workspace"}
                    ]))
                };
                let answers = self.ask(json!({"questions":[{"id":"workspace","header":header,"question":question,"options":options}]}), false).await?;
                let approved = answers["workspace"].as_array().and_then(|a| a.first()).and_then(Value::as_str).is_some_and(|s| s != "取消" && s != "Cancel");
                if !approved { return Ok("User cancelled workspace switch".into()); }
                let selected = match requested {
                    Some(path) => workbench::directory(path)?,
                    None => match workbench::pick().await? {
                        Some(path) => workbench::directory(&path)?,
                        None => return Ok("User cancelled folder picker".into()),
                    },
                };
                if sensitive(&selected) { return Err(fail("Restricted workspace path")); }
                self.session.workdir = Some(selected.to_string_lossy().into_owned());
                self.session.thread_id = None;
                self.session.worktree_branch = None;
                self.session.base_workdir = None;
                store::refresh_scratch(self.root, self.session);
                store::save_if_present(self.root, self.session)?;
                self.work = selected.clone();
                let _ = self.ch.send(Event::session_at(self.root, self.session));
                let entries = workbench::list(&selected, "").unwrap_or_default().into_iter().take(40).map(|e| e.name).collect::<Vec<_>>();
                let git = workbench::status(&selected).await.unwrap_or_default();
                return Ok(json!({"workdir":selected,"entries":entries,"git":git,"project_notes":instructions::for_builtin(&self.opts.lang, &selected, self.opts.clarify)}).to_string());
            }
            _ => (),
        }
        let required = |name: &str| {
            args[name].as_str().ok_or_else(|| Error::Other(format!("Missing string {name}")))
        };
        let flag = |name: &str| match args.get(name) {
            None => Ok(false),
            Some(v) => v.as_bool().ok_or_else(|| fail("Expected a boolean")),
        };
        let path = match (call.name.as_str(), args.get("path")) {
            ("list_files" | "glob" | "grep", None) => "",
            _ => required("path")?,
        };
        let preview = match call.name.as_str() {
            "glob" => required("pattern")?,
            "grep" => required("query")?,
            "list_files" if path.is_empty() => ".",
            _ => path,
        };
        self.activity.tool(&call.name, Some(preview));
        let (base, rel) = target(&self.work, &self.opts.prompt, path)?;
        let (kind, target, output) = match call.name.as_str() {
            "list_files" => {
                let entries = workbench::list(&base, &rel)?.into_iter()
                    .filter(|e| !sensitive(Path::new(&e.rel_path))).take(500);
                ("list", if path.is_empty() { "." } else { path }, records(entries))
            }
            "glob" => {
                let pattern = required("pattern")?;
                ("glob", pattern, records(workbench::glob(&base, &rel, pattern)?))
            }
            "grep" => {
                let query = required("query")?;
                let hits = workbench::grep_ex(&base, &rel, query, &workbench::GrepOptions {
                    case_sensitive: flag("case_sensitive")?, regex: flag("regex")?, fixed_strings: flag("fixed_strings")?,
                    glob: args.get("glob").and_then(Value::as_str).map(str::to_owned), context_lines: args.get("context_lines").and_then(Value::as_u64).unwrap_or(0) as usize,
                })?;
                ("grep", query, records(hits))
            }
            "read_file" => {
                let window = workbench::read_lines(
                    &base, &rel, optional_line(&args, "start_line")?, optional_line(&args, "end_line")?,
                )?;
                ("read", path, window_json(window))
            }
            "edit_file" | "write_file" => {
                let kind = if call.name == "edit_file" {
                    if let Some(edits) = args.get("edits").and_then(Value::as_array) {
                        let edits: Vec<workbench::EditSpec> = serde_json::from_value(Value::Array(edits.clone())).map_err(|_| fail("Invalid edits"))?;
                        workbench::edit_ex(&base, &rel, &edits)?;
                    } else {
                        workbench::edit(&base, &rel, required("old_string")?, required("new_string")?, flag("replace_all")?)?;
                    }
                    "update"
                } else {
                    workbench::write_with_kind(&base, &rel, required("content")?)?
                };
                emit(
                    self.session,
                    self.ch,
                    json!({"type":"file_change","status":"completed","id":id,"changes":[{"kind":kind,"path":path}]}),
                );
                return Ok("Saved".into());
            }
            "delete_file" => {
                workbench::delete_file(&base, &rel)?;
                emit(self.session, self.ch, json!({"type":"file_change","status":"completed","id":id,"changes":[{"kind":"delete","path":path}]}));
                return Ok("Deleted".into());
            }
            "move_file" => {
                let destination = required("destination")?;
                let (dst_base, dst_rel) = target(&self.work, &self.opts.prompt, destination)?;
                if dst_base != base { return Err(fail("Move destination must stay in the same project")); }
                workbench::move_file(&base, &rel, &dst_rel)?;
                emit(self.session, self.ch, json!({"type":"file_change","status":"completed","id":id,"changes":[{"kind":"delete","path":path},{"kind":"add","path":destination}]}));
                return Ok("Moved".into());
            }
            _ => return Err(fail("Unknown tool")),
        };
        emit(
            self.session, self.ch,
            json!({"id":id,"type":"explore","kind":kind,"target":target,"status":"completed"}),
        );
        Ok(output)
    }
    fn consume(&mut self, wire: Wire, history: &mut Vec<Value>, assistant: Option<&str>, steers: Vec<SteerOptions>) -> Result<()> {
        if steers.is_empty() {
            return Ok(());
        }
        wire.steer(history, assistant, &steers)?;
        let ids = steers.iter().map(|s| s.id.clone()).collect();
        let _ = self.ch.send(Event::SteerConsumed { ids });
        for steer in steers {
            let images: Vec<_> = steer.images.into_iter().map(|image| image.data).collect();
            emit(self.session, self.ch, json!({
                "id":steer.id, "type":"steer_message", "text":steer.prompt,
                "images":images, "interrupt":steer.interrupt,
            }));
        }
        Ok(())
    }

    async fn run(&mut self, prep: &Prepared) -> Result<Outcome> {
        let opts = self.opts;
        let wire = Wire::for_vendor(&prep.vendor);
        let system = instructions::for_builtin(&opts.lang, &self.work, opts.clarify);
        let mut history = wire.history(self.session, opts)?;
        let mut tool_rounds = 0;
        while tool_rounds < 64 {
            let reasoning = uid();
            let message = uid();
            let reply = tokio::select! {
                biased;
                steers = self.reservation.interrupted() => {
                    // Dropping the stream discards incomplete calls and signatures.
                    // Only visible assistant text belongs in the next request.
                    let mut partial = String::new();
                    for item in &mut self.session.turns.last_mut().unwrap().items {
                        if item["id"] == message || item["id"] == reasoning {
                            if item["id"] == message {
                                partial = item["text"].as_str().unwrap_or_default().to_owned();
                            }
                            item["status"] = "stopped".into();
                            let _ = self.ch.send(Event::Item { item: item.clone() });
                        }
                    }
                    self.consume(wire, &mut history, Some(&partial), steers)?;
                    continue;
                }
                result = wire.stream(prep, opts, &history, &system, &mut self.activity, |kind, text| {
                    let id = if kind == "reasoning" {
                        &reasoning
                    } else {
                        &message
                    };
                    appserver::append(self.session, self.ch, id, kind, "text", text);
                }) => result?,
            };
            for (id, kind, text) in [
                (reasoning, "reasoning", &reply.reasoning),
                (message, "agent_message", &reply.text),
            ] {
                if !text.is_empty() {
                    emit(
                        self.session,
                        self.ch,
                        json!({"id":id,"type":kind,"text":text,"status":"completed"}),
                    );
                }
            }
            if reply.calls.is_empty() {
                let steers = self.reservation.drain(Drain::Finish);
                if steers.is_empty() {
                    return Ok(Outcome::Done);
                }
                self.consume(wire, &mut history, Some(&reply.text), steers)?;
                continue;
            }
            if reply.calls.len() > 64 {
                return Err(fail("Too many tool calls"));
            }
            let mut results = vec![];
            let calls: Vec<&Call> = reply.calls.values().collect();
            let mut index = 0;
            while index < calls.len() {
                if Self::readonly(&calls[index].name) {
                    let start = index;
                    while index < calls.len() && Self::readonly(&calls[index].name) { index += 1; }
                    let batch = &calls[start..index];
                    let work = self.work.clone();
                    let prompt = self.opts.prompt.clone();
                    let network = self.prep.network.clone();
                    let batch_args: Vec<(String, String)> = batch.iter().map(|call| (call.name.clone(), call.args.clone())).collect();
                    let outputs = stream::iter(batch_args.into_iter().map(move |(name, args)| {
                        let work = work.clone();
                        let prompt = prompt.clone();
                        let network = network.clone();
                        async move { Self::readonly_tool_at(&work, &prompt, &network, &name, &args).await }
                    }))
                        .buffered(6).collect::<Vec<_>>().await;
                    for (call, output) in batch.iter().zip(outputs) {
                        let output = output.unwrap_or_else(|e| format!("Tool error: {e}"));
                        let id = uid();
                        let kind = match call.name.as_str() { "list_files" => "list", "read_file" => "read", other => other };
                        let parsed: Value = serde_json::from_str(&call.args).unwrap_or_default();
                        let target = match call.name.as_str() {
                            "glob" => parsed.get("pattern").and_then(Value::as_str).unwrap_or(""),
                            "grep" => parsed.get("query").and_then(Value::as_str).unwrap_or(""),
                            _ => parsed.get("path").and_then(Value::as_str).unwrap_or("."),
                        };
                        emit(self.session, self.ch, json!({"id":id,"type":"explore","kind":kind,"target":target,"status":"completed"}));
                        results.push(bounded(output));
                    }
                    continue;
                }
                let call = calls[index];
                index += 1;
                if self.interrupted.is_empty() {
                    self.interrupted = self.reservation.drain(Drain::Interrupt);
                }
                if !self.interrupted.is_empty() {
                    // Every tool_use still requires a matching result, even for
                    // calls superseded before they could run.
                    results.push("Skipped due to updated user instructions".into());
                    continue;
                }
                let output = self
                    .tool(call)
                    .await
                    .unwrap_or_else(|e| format!("Tool error: {e}"));
                results.push(bounded(output));
            }
            if tool_rounds == 56 && !results.is_empty() {
                let last = results.len() - 1;
                results[last].push_str("\nPlease begin wrapping up the task and run final verification soon.");
            }
            wire.follow(&mut history, &reply, &results)?;
            let mut steers = std::mem::take(&mut self.interrupted);
            steers.extend(self.reservation.drain(Drain::AfterTools));
            self.consume(wire, &mut history, None, steers)?;
            tool_rounds += 1;
        }
        Err(fail("Tool call limit reached"))
    }
}

pub(super) async fn drive_at(
    root: &Path,
    opts: &SendOptions,
    prep: &Prepared,
    reservation: &Reservation,
    session: &mut store::Session,
    ch: &Channel<Event>,
    stop: oneshot::Receiver<()>,
    answers: mpsc::UnboundedReceiver<Answer>,
) -> Result<Outcome> {
    let work = workbench::directory(
        opts.workdir
            .as_deref()
            .ok_or_else(|| fail("Missing project"))?,
    )?;
    let mut turn = Turn {
        activity: Activity::new(ch),
        session,
        ch,
        answers,
        work,
        root,
        opts,
        reservation,
        prep,
        interrupted: vec![],
    };
    reservation.begin_builtin();
    let outcome = tokio::select! {
        biased;
        _=stop=>Ok(Outcome::Stopped),
        result=turn.run(prep)=>result,
    };
    reservation.end_builtin();
    for item in &mut session.turns.last_mut().unwrap().items {
        if item["status"] == "pending" || item["status"] == "in_progress" {
            item["status"] = if item["type"] == "question" {
                "expired"
            } else {
                "stopped"
            }
            .into();
            let _ = ch.send(Event::Item { item: item.clone() });
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::test_relay::serve;
    use super::super::{cancel_steer, reserve, steer, SharedRuns};
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};
    fn stream(items: Vec<Value>) -> (&'static str, String) {
        (
            "200 OK",
            items
                .into_iter()
                .map(|v| format!("data: {v}\r\n\r\n"))
                .collect(),
        )
    }
    fn test_session(
        path: &Path,
        origin: String,
        vendor: &str,
    ) -> (store::Session, SendOptions, Prepared) {
        let id = uid();
        let session=serde_json::from_value(json!({"id":id,"title":"turn","updated_at":0,"turns":[{"prompt":"test","status":"running"}]})).unwrap();
        let opts=serde_json::from_value(json!({"session":id,"prompt":"test","model":"model","workdir":path,"harness":"builtin"})).unwrap();
        let prep = Prepared {
            owner: store::Owner {
                account_id: 1,
                origin,
            },
            api_key: "dummy".into(),
            agent_pat: None,
            vendor: vendor.into(),
            network: Default::default(), http: reqwest::Client::new(),
        };
        (session, opts, prep)
    }
    fn reservation(opts: &SendOptions, prep: &Prepared) -> Reservation {
        reserve(SharedRuns::default(), &prep.owner, &opts.session).unwrap().reservation
    }

    fn body(r: &str) -> Value {
        serde_json::from_str(r.split_once("\r\n\r\n").unwrap().1).unwrap()
    }
    fn call(name: &str, args: Value) -> Call {
        Call { id: uid(), name: name.into(), args: args.to_string(), ..Default::default() }
    }

    fn update(session: &str, id: &str, interrupt: bool) -> SteerOptions {
        SteerOptions {
            session: session.into(), id: id.into(), prompt: format!("change {id}"),
            images: vec![], interrupt,
        }
    }

    async fn run_with_updates(
        session: &mut store::Session,
        opts: &SendOptions,
        prep: &Prepared,
        on_event: impl Fn(&Value, &SharedRuns, &store::Owner, &str) + Send + Sync + 'static,
    ) -> Vec<Value> {
        let runs = SharedRuns::default();
        let active = reserve(runs.clone(), &prep.owner, &opts.session).unwrap();
        let events = Arc::new(Mutex::new(vec![]));
        let captured = events.clone();
        let owner = prep.owner.clone();
        let id = opts.session.clone();
        let registry = runs.clone();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            let event = serde_json::from_str(&raw).unwrap();
            on_event(&event, &registry, &owner, &id);
            captured.lock().unwrap().push(event);
            Ok(())
        });
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            drive_at(&crate::agent::root(), opts, prep, &active.reservation, session, &ch, active.stop, active.answers),
        ).await.expect("builtin stalled").unwrap();
        assert!(matches!(result, Outcome::Done));
        assert!(!steer(&runs, prep.owner.clone(), update(&opts.session, "late", true)).unwrap().accepted);
        assert!(session.turns[0].items.iter().all(|i| i["type"] != "activity" && i["type"] != "steer_consumed"));
        let captured = events.lock().unwrap();
        captured.clone()
    }

    #[tokio::test]
    async fn soft_queue_waits_for_reply_and_recall_removes_only_unconsumed_messages() {
        let dir = tempfile::tempdir().unwrap();
        let (origin, seen) = serve(vec![
            stream(vec![
                json!({"choices":[{"delta":{"content":"first"}}]}),
                json!({"choices":[{"delta":{"content":" reply"},"finish_reason":"stop"}]}),
            ]),
            stream(vec![json!({"choices":[{"delta":{"content":"updated"},"finish_reason":"stop"}]})]),
        ]).await;
        let (mut session, opts, prep) = test_session(dir.path(), origin, "deepseek");
        let events = run_with_updates(&mut session, &opts, &prep, |e, runs, owner, id| {
            if e["type"] == "delta" && e["text"] == "first" {
                for (name, interrupt) in [("one", false), ("recall", false), ("cancel-now", true), ("two", false)] {
                    assert!(steer(runs, owner.clone(), update(id, name, interrupt)).unwrap().accepted);
                }
                for name in ["cancel-now", "recall"] {
                    assert!(cancel_steer(runs, owner.clone(), id.into(), name));
                    assert!(!cancel_steer(runs, owner.clone(), id.into(), name));
                }
            }
            if e["type"] == "steer_consumed" {
                assert!(!cancel_steer(runs, owner.clone(), id.into(), "one"));
            }
        }).await;
        let requests = seen.await.unwrap();
        let messages = &body(&requests[1])["messages"];
        assert_eq!(messages[2], json!({"role":"assistant","content":"first reply"}));
        assert_eq!(messages[3], json!({"role":"user","content":"change one"}));
        assert_eq!(messages[4], json!({"role":"user","content":"change two"}));
        assert_eq!(messages.as_array().unwrap().len(), 5);
        let consumed: Vec<_> = events.iter().filter(|e| e["type"] == "steer_consumed").collect();
        assert_eq!(consumed, [&json!({"type":"steer_consumed","ids":["one","two"]})]);
        session.account_id = Some(prep.owner.account_id);
        session.origin = Some(prep.owner.origin.clone());
        store::save(dir.path(), &session).unwrap();
        let saved = store::load_visible(dir.path(), &opts.session, &prep.owner).unwrap();
        let items = &saved.turns[0].items;
        assert_eq!(items.len(), 4);
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[3]["text"], "updated");
        for (index, name) in [(1, "one"), (2, "two")] {
            assert_eq!(items[index], json!({"type":"steer_message","id":name,"text":format!("change {name}"),
                "images":[],"interrupt":false}));
            assert!(events.iter().any(|e| e["type"] == "item" && e["item"] == items[index]));
        }
    }

    #[tokio::test]
    async fn responses_completes_partial_arguments_before_following_with_a_soft_steer() {
        let dir = tempfile::tempdir().unwrap();
        let args = json!({"pattern":"*.rs"}).to_string();
        let (origin, seen) = serve(vec![
            stream(vec![
                json!({"type":"response.output_item.added","output_index":0,
                    "item":{"type":"function_call","call_id":"list","name":"glob","arguments":""}}),
                json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\"pattern\":\"*."}),
                json!({"type":"response.completed","response":{"output":[
                    {"type":"function_call","call_id":"list","name":"glob","arguments":args}
                ]}}),
            ]),
            stream(vec![
                json!({"type":"response.output_text.delta","delta":"done"}),
                json!({"type":"response.completed"}),
            ]),
        ]).await;
        let (mut session, opts, prep) = test_session(dir.path(), origin, "openai");
        let events = run_with_updates(&mut session, &opts, &prep, |e, runs, owner, id| {
            if e["phase"] == "exploring" && e["target"] == "*." {
                assert!(steer(runs, owner.clone(), update(id, "next", false)).unwrap().accepted);
            }
        }).await;
        let requests = seen.await.unwrap();
        let input = &body(&requests[1])["input"];
        assert_eq!(input[1]["arguments"], args);
        assert_eq!(input[2], json!({"type":"function_call_output","call_id":"list","output":"[]"}));
        assert_eq!(input[3], json!({"role":"user","content":"change next"}));
        assert_eq!(session.turns[0].items[0]["target"], "*.rs");
        let last = events.iter().rev().find(|e| e["type"] == "activity").unwrap();
        assert_eq!(last["streamed_chars"], args.chars().count() + 4);
    }

    #[tokio::test]
    async fn immediate_interrupt_replaces_an_open_stream_without_replaying_partial_tools() {
        use crate::api::test_relay::read_request;
        use tokio::{io::AsyncWriteExt, net::TcpListener};
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut first, _) = listener.accept().await.unwrap();
            assert!(read_request(&mut first).await.starts_with("POST /v1/messages "));
            let partial = stream(vec![
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}),
                json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"pending","name":"write_file"}}),
                json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"note"}}),
            ]).1;
            first.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n{partial}").as_bytes()).await.unwrap();
            // No message_stop or EOF until the replacement request arrives.
            let (mut next, _) = listener.accept().await.unwrap();
            let request = read_request(&mut next).await;
            drop(first);
            let done = stream(vec![
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"done"}}),
                json!({"type":"message_stop"}),
            ]).1;
            next.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{done}", done.len()).as_bytes()).await.unwrap();
            request
        });
        let (mut session, opts, prep) = test_session(dir.path(), origin, "gemini");
        let events = run_with_updates(&mut session, &opts, &prep, |e, runs, owner, id| {
            if e["phase"] == "editing" && e["target"] == "note" {
                assert!(steer(runs, owner.clone(), update(id, "now", true)).unwrap().accepted);
            }
        }).await;
        let request = server.await.unwrap();
        assert!(request.starts_with("POST /v1/messages "));
        assert_eq!(body(&request)["messages"], json!([
            {"role":"user","content":"test"},
            {"role":"assistant","content":"partial"},
            {"role":"user","content":"change now"}
        ]));
        let items = &session.turns[0].items;
        assert_eq!(items[0]["status"], "stopped");
        assert_eq!(items[1]["interrupt"], true);
        assert_eq!(items[2]["text"], "done");
        assert!(!dir.path().join("note").exists());
        assert!(events.contains(&json!({"type":"steer_consumed","ids":["now"]})));
        let last = events.iter().rev().find(|e| e["type"] == "activity").unwrap();
        assert_eq!(last["streamed_chars"], "partial{\"path\":\"notedone".chars().count());
    }

    #[tokio::test]
    async fn interrupt_expires_question_and_skips_stale_edits_with_paired_results() {
        let dir = tempfile::tempdir().unwrap();
        let (origin, seen) = serve(vec![
            stream(vec![
                json!({"type":"content_block_start","index":0,"content_block":{
                    "type":"tool_use","id":"pick","name":"request_user_input",
                    "input":{"questions":[{"id":"q","question":"Which?"}]}
                }}),
                json!({"type":"content_block_start","index":1,"content_block":{
                    "type":"tool_use","id":"save","name":"write_file","input":{"path":"stale.txt","content":"old"}
                }}),
                json!({"type":"message_stop"}),
            ]),
            stream(vec![
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"updated"}}),
                json!({"type":"message_stop"}),
            ]),
        ]).await;
        let (mut session, opts, prep) = test_session(dir.path(), origin, "anthropic");
        let events = run_with_updates(&mut session, &opts, &prep, |e, runs, owner, id| {
            if e["item"]["status"] == "pending" {
                let mut steer_now = update(id, "now", true);
                steer_now.images.push(super::super::Attachment { data:"data:image/png;base64,SGk=".into() });
                assert!(steer(runs, owner.clone(), steer_now).unwrap().accepted);
            }
        }).await;
        let requests = seen.await.unwrap();
        let messages = &body(&requests[1])["messages"];
        assert_eq!(messages.as_array().unwrap().len(), 3);
        assert_eq!(messages[1]["role"], "assistant");
        assert_eq!(messages[2]["role"], "user");
        let blocks = &messages[2]["content"];
        assert_eq!(blocks[0]["tool_use_id"], "pick");
        assert_eq!(blocks[1]["tool_use_id"], "save");
        assert_eq!(blocks[2], json!({"type":"text","text":"change now"}));
        assert_eq!(blocks[3]["source"]["data"], "SGk=");
        assert!(!dir.path().join("stale.txt").exists());
        assert!(events.iter().any(|e| e["item"]["status"] == "expired"));
        let items = &session.turns[0].items;
        assert_eq!(items[0]["status"], "expired");
        assert_eq!(items[1]["images"], json!(["data:image/png;base64,SGk="]));
        assert_eq!(items[2]["text"], "updated");
    }

    #[tokio::test]
    async fn tools_explore_edit_and_keep_json_intact_across_wire_limits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        workbench::write(&root, "sub/a.rs", "top\nFind.me\nbottom\n").unwrap();
        let (mut session, opts, prep) = test_session(&root, String::new(), "openai");
        let (_, answers) = mpsc::unbounded_channel();
        let ch = Channel::new(|_| Ok(()));
        let mut turn = Turn { interrupted: vec![], activity: Activity::new(&ch), session: &mut session, ch: &ch, answers, work: root.clone(), root: &root, opts: &opts, reservation: &reservation(&opts, &prep), prep: &prep };
        for (name, args, kind, target) in [
            ("list_files", json!({}), "list", "."),
            ("glob", json!({"path":"sub","pattern":"**/*.rs"}), "glob", "**/*.rs"),
            ("grep", json!({"path":"sub","query":"find."}), "grep", "find."),
            ("read_file", json!({"path":"sub/a.rs","start_line":2,"end_line":2}), "read", "sub/a.rs"),
        ] {
            let answer = turn.tool(&call(name, args)).await.unwrap();
            let result: Value = serde_json::from_str(&answer).unwrap();
            match kind {
                "list" => assert_eq!(result[0]["name"], "sub"),
                "glob" => assert_eq!(result, json!(["sub/a.rs"])),
                "grep" => assert_eq!(result, json!([{"path":"sub/a.rs","line":2,"text":"Find.me"}])),
                _ => assert_eq!(result, json!({"rel_path":"sub/a.rs","content":"2: Find.me","truncated":false,
                    "total_lines":3,"start_line":2,"end_line":2})),
            }
            let item = turn.session.turns[0].items.last().unwrap();
            assert!(item["id"].is_string());
            assert_eq!(*item, json!({"type":"explore","id":item["id"],"kind":kind,"target":target,"status":"completed"}));
        }
        let edit = |old| call("edit_file", json!({"path":"sub/a.rs","old_string":old,"new_string":"changed"}));
        assert!(turn.tool(&edit("missing")).await.is_err());
        assert_eq!(turn.session.turns[0].items.len(), 4);
        turn.tool(&edit("Find.me")).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("sub/a.rs")).unwrap(), "top\nchanged\nbottom\n");
        let item = turn.session.turns[0].items.last().unwrap();
        assert_eq!(item["type"], "file_change");
        assert_eq!(item["changes"], json!([{"kind":"update","path":"sub/a.rs"}]));
        workbench::write(&root, "long", &"\"一\n".repeat(50000)).unwrap();
        let result = turn.tool(&call("read_file", json!({"path":"long"}))).await.unwrap();
        assert!(result.len() <= TOOL_LIMIT);
        let parsed: Value = serde_json::from_str(&result).unwrap();
        assert_eq!(parsed["truncated"], true);
        assert_eq!(parsed["total_lines"], 50000);
        assert_eq!(parsed["end_line"], parsed["content"].as_str().unwrap().lines().count());
    }

    #[tokio::test]
    async fn only_the_current_prompt_can_authorize_external_targets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let outside = root.join("outside");
        std::fs::write(&outside, "private").unwrap();
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        let (mut session, opts, prep) = test_session(&project, String::new(), "openai");
        session.turns.insert(0, serde_json::from_value(json!({
            "prompt":outside,"status":"done","items":[{"type":"agent_message","text":outside}]
        })).unwrap());
        workbench::write(&project, "note", outside.to_str().unwrap()).unwrap();
        let (_, answers) = mpsc::unbounded_channel();
        let ch = Channel::new(|_| Ok(()));
        let mut turn = Turn { interrupted: vec![], activity: Activity::new(&ch), session: &mut session, ch: &ch, answers, work: project.clone(), root: &project, opts: &opts, reservation: &reservation(&opts, &prep), prep: &prep };
        turn.tool(&call("read_file", json!({"path":"note"}))).await.unwrap();
        for name in ["glob","grep","list_files","edit_file","read_file","write_file"] {
            for path in [outside.to_str().unwrap(), root.to_str().unwrap(), "../outside", ".git/info", "credentials.json"] {
                let args = json!({"path":path,"query":"private","pattern":"**","old_string":"private",
                    "new_string":"changed","content":"changed"});
                assert!(turn.tool(&call(name, args)).await.is_err(), "{name} {path}");
            }
        }
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "private");
        assert_eq!(turn.session.turns[1].items.len(), 1);
    }

    #[tokio::test]
    async fn builtin_validates_all_questions_before_emitting_and_normalizes_string_options() {
        let dir = tempfile::tempdir().unwrap();
        let (mut session, opts, prep) = test_session(dir.path(), String::new(), "openai");
        let (tx, answers) = mpsc::unbounded_channel();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            let event: Value = serde_json::from_str(&raw).unwrap();
            if event["type"] == "activity" { return Ok(()); }
            let item = &event["item"];
            assert_eq!(item["questions"][0]["options"], json!([{"label":"单栏"},{"label":"双栏"}]));
            if item["status"] == "pending" {
                tx.send((item["request"].as_str().unwrap().into(),
                    BTreeMap::from([("layout".into(), vec!["单栏".into()])]))).unwrap();
            }
            Ok(())
        });
        let mut turn = Turn { interrupted: vec![], activity: Activity::new(&ch), session: &mut session, ch: &ch, answers, work: dir.path().to_owned(), root: dir.path(), opts: &opts, reservation: &reservation(&opts, &prep), prep: &prep };
        let valid = json!({"id":"layout","question":"Layout?","options":["单栏","双栏"]});
        let invalid = json!({"id":"tone","question":"Tone?","options":[{"description":"missing label"}]});
        assert!(turn.tool(&call("request_user_input", json!({"questions":[valid, invalid]}))).await.is_err());
        assert!(turn.session.turns[0].items.is_empty());
        let result = turn.tool(&call("request_user_input", json!({"questions":[valid]}))).await.unwrap();
        assert_eq!(result, json!({"layout":["单栏"]}).to_string());
    }

    #[tokio::test]
    async fn localized_exec_approval_is_explicit_and_limited_to_the_live_task() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for (lang, header, once, task, cancel) in [
            ("zh-CN", "终端命令", "运行本次", "本任务始终允许", "取消"),
            ("en", "Terminal", "Run once", "Allow for this task", "Cancel"),
        ] {
            let (mut session, mut opts, prep) = test_session(&root, String::new(), "openai");
            opts.lang = lang.into();
            opts.clarify = Some(false);
            let runs = SharedRuns::default();
            let active = reserve(runs.clone(), &prep.owner, &opts.session).unwrap();
            let (tx, answers) = mpsc::unbounded_channel();
            let responses = Mutex::new([vec![cancel], vec![once, task], vec![once], vec![task]].into_iter());
            let ch = Channel::new(move |body| {
                let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
                let event: Value = serde_json::from_str(&raw).unwrap();
                let item = &event["item"];
                if item["status"] == "pending" {
                    let q = &item["questions"][0];
                    assert_eq!(q["header"], header);
                    assert!(q["question"].as_str().unwrap().ends_with("\necho hello"));
                    let options = q["options"].as_array().unwrap();
                    assert_eq!(options.iter().map(|o| o["label"].as_str().unwrap()).collect::<Vec<_>>(), [once, task, cancel]);
                    let answer = responses.lock().unwrap().next().expect("asked after approval");
                    tx.send((item["request"].as_str().unwrap().into(), BTreeMap::from([
                        ("run".into(), answer.into_iter().map(String::from).collect())
                    ]))).unwrap();
                }
                Ok(())
            });
            let mut turn = Turn { interrupted: vec![], activity: Activity::new(&ch), session: &mut session, ch: &ch, answers, work: root.clone(), root: &root, opts: &opts, reservation: &active.reservation, prep: &prep };
            let command = |name| call(name, json!({"command":"echo hello"}));
            for name in ["exec", "run_command"] {
                assert_eq!(turn.tool(&command(name)).await.unwrap(), "User declined command");
                assert!(!turn.reservation.exec_allowed());
            }
            assert!(turn.tool(&command("exec_command")).await.unwrap().contains("hello"));
            assert!(!turn.reservation.exec_allowed());
            assert!(turn.tool(&command("exec")).await.unwrap().contains("hello"));
            assert!(turn.reservation.exec_allowed());
            assert!(turn.tool(&command("run_command")).await.unwrap().contains("hello"));
            assert!(turn.session.turns[0].items.iter()
                .filter(|item| item["type"] == "question")
                .all(|item| item["status"] == "answered" && item.get("answers").is_none()));
            drop(turn);
            drop(active);
            let next = reserve(runs.clone(), &prep.owner, &opts.session).unwrap();
            assert!(next.reservation.exec_allowed());
            assert!(!reservation(&opts, &prep).exec_allowed());
            let other = store::Owner { account_id: 2, ..prep.owner.clone() };
            let other_origin = store::Owner { origin: "another".into(), ..prep.owner.clone() };
            for other in [other, other_origin] {
                assert!(!reserve(runs.clone(), &other, &opts.session).unwrap().reservation.exec_allowed());
            }
            assert!(!reserve(runs.clone(), &prep.owner, &uid()).unwrap().reservation.exec_allowed());
            drop(next);
            session.account_id = Some(prep.owner.account_id);
            session.origin = Some(prep.owner.origin.clone());
            store::save(&root, &session).unwrap();
            super::super::delete_at(&root, &runs, prep.owner.clone(), opts.session.clone()).await.unwrap();
            assert!(!reserve(runs, &prep.owner, &opts.session).unwrap().reservation.exec_allowed());
        }
    }

    #[tokio::test]
    async fn deletion_cannot_be_undone_by_an_in_flight_approval() {
        let dir = tempfile::tempdir().unwrap();
        let (_, opts, prep) = test_session(dir.path(), String::new(), "openai");
        let runs = SharedRuns::default();
        let mut active = reserve(runs.clone(), &prep.owner, &opts.session).unwrap();
        assert!(active.reservation.allow_task_exec());
        active.reservation.begin_builtin();
        assert!(steer(&runs, prep.owner.clone(), update(&opts.session, "queued", false)).unwrap().accepted);
        let deletion = super::super::delete_at(dir.path(), &runs, prep.owner.clone(), opts.session.clone());
        let worker = async {
            (&mut active.stop).await.unwrap();
            assert!(runs.state().turns[&active.reservation.key].steers.is_empty());
            assert!(!steer(&runs, prep.owner.clone(), update(&opts.session, "late", true)).unwrap().accepted);
            assert!(!active.reservation.exec_allowed());
            assert!(!active.reservation.allow_task_exec());
            drop(active);
        };
        let (deleted, _) = tokio::join!(deletion, worker);
        deleted.unwrap();
        assert!(!reserve(runs, &prep.owner, &opts.session).unwrap().reservation.exec_allowed());
    }

    #[tokio::test]
    async fn next_turn_receives_choices_and_paths_after_inspect_ask_edit() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        workbench::write(&root, "welcome.txt", "Heading\nOld title\n").unwrap();
        let invoke = |name, args: Value| stream(vec![json!({"choices":[{
            "delta":{"tool_calls":[{"id":uid(),"function":{"name":name,"arguments":args.to_string()}}]},
            "finish_reason":"tool_calls"
        }]})]);
        let finish = || stream(vec![json!({"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]})]);
        let (origin, seen) = serve(vec![
            invoke("read_file", json!({"path":"welcome.txt","start_line":2})),
            invoke("request_user_input", json!({"questions":[
                {"id":"tone","question":"How should we greet people?","options":[
                    {"label":"Friendly (Recommended)"},{"label":"Formal"}
                ]}
            ]})),
            invoke("edit_file", json!({"path":"welcome.txt","old_string":"Old title","new_string":"Hi there!"})),
            finish(), finish(),
        ]).await;
        let (mut session, mut opts, prep) = test_session(&root, origin, "deepseek");
        let (tx, answers) = mpsc::unbounded_channel();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            let event: Value = serde_json::from_str(&raw).unwrap();
            let item = &event["item"];
            if item["status"] == "pending" {
                tx.send((item["request"].as_str().unwrap().into(),
                    BTreeMap::from([("tone".into(), vec!["Friendly (Recommended)".into()])]))).unwrap();
            }
            Ok(())
        });
        let (_tx, stop) = oneshot::channel();
        let result = drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut session, &ch, stop, answers).await.unwrap();
        assert!(matches!(result, Outcome::Done));
        assert_eq!(std::fs::read_to_string(root.join("welcome.txt")).unwrap(), "Heading\nHi there!\n");
        let kinds: Vec<_> = session.turns[0].items.iter().map(|v| v["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["explore", "question", "file_change", "agent_message"]);
        session.turns[0].status = "done".into();
        session.account_id = Some(prep.owner.account_id);
        session.origin = Some(prep.owner.origin.clone());
        store::save(&root, &session).unwrap();
        opts.prompt = "Keep the same greeting".into();
        let mut reopened = store::begin_turn(&root, &opts.session, "test".into(), &prep.owner,
            serde_json::from_value(json!({"prompt":opts.prompt,"status":"running"})).unwrap()).unwrap();
        let (_, answers) = mpsc::unbounded_channel();
        let (_tx, stop) = oneshot::channel();
        let result = drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut reopened, &ch, stop, answers).await.unwrap();
        assert!(matches!(result, Outcome::Done));
        let requests = seen.await.unwrap();
        let messages = &body(&requests[4])["messages"];
        assert_eq!(messages[3]["content"], opts.prompt);
        let summary = messages[2]["content"].as_str().unwrap();
        for detail in ["How should we greet people?", "Friendly (Recommended)", "welcome.txt", "update", "Done"] {
            assert!(summary.contains(detail), "missing {detail}");
        }
        assert!(!summary.contains("Old title") && !summary.contains("Hi there!"));
    }

    #[tokio::test]
    async fn deepseek_loop_streams_reasons_writes_answers_and_continues() {
        let dir = tempfile::tempdir().unwrap();
        let (origin,seen)=serve(vec![
            stream(vec![
                json!({"choices":[{"delta":{"reasoning_content":"checking"}}]}),
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"f","function":{"name":"write_file","arguments":"{\"path\":\"note\","}}]}}]}),
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"content\":\"hello\"}"}},
                    {"index":1,"id":"q","function":{"name":"request_user_input","arguments":json!({"questions":[{"id":"choice","question":"Which?"}]}).to_string()}},
                    {"index":2,"id":"cmd","function":{"name":"exec","arguments":json!({"command":"echo hello"}).to_string()}}
                ]},"finish_reason":"tool_calls"}]})
            ]),
            stream(vec![json!({"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]})]),
        ]).await;
        let (mut session, opts, prep) = test_session(dir.path(), origin, "deepseek");
        let (tx, rx) = mpsc::unbounded_channel();
        let events = Arc::new(Mutex::new(vec![]));
        let captured = events.clone();
        let ch = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(raw) = body {
                let v: Value = serde_json::from_str(&raw).unwrap();
                if v["item"]["status"] == "pending" {
                    let id = v["item"]["questions"][0]["id"].as_str().unwrap();
                    let answer = if id == "run" { "Run" } else { "yes" };
                    tx.send((
                        v["item"]["request"].as_str().unwrap().into(),
                        BTreeMap::from([(id.to_owned(), vec![answer.into()])]),
                    ))
                    .unwrap();
                }
                captured.lock().unwrap().push(v);
            }
            Ok(())
        });
        let (_tx, stop) = oneshot::channel();
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut session, &ch, stop, rx),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(matches!(out, Outcome::Done));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("note")).unwrap(),
            "hello"
        );
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("POST /v1/chat/completions "));
        assert!(body(&requests[0])["messages"][0]["content"].as_str().unwrap().contains("proactively call request_user_input"));
        let m = &body(&requests[1])["messages"];
        assert_eq!(m[2]["reasoning_content"], "checking");
        assert_eq!(m[3]["tool_call_id"], "f");
        assert!(m[4]["content"].as_str().unwrap().contains("yes"));
        assert!(m[5]["content"].as_str().unwrap().contains("hello"));
        let events = events.lock().unwrap();
        let activities: Vec<_> = events.iter().filter(|e| e["type"] == "activity").collect();
        assert_eq!(activities[0]["phase"], "thinking");
        assert!(activities.iter().any(|a| a["phase"] == "asking"));
        assert!(activities.iter().any(|a| a["phase"] == "command" && a["target"] == "echo hello"));
        let last = activities.last().unwrap();
        assert_eq!(last["phase"], "responding");
        let arg_chars: usize = m[2]["tool_calls"].as_array().unwrap().iter()
            .map(|call| call["function"]["arguments"].as_str().unwrap().chars().count()).sum();
        assert_eq!(last["streamed_chars"], arg_chars + "checking完成".chars().count());
        assert!(session.turns[0].items.iter().all(|item| item["type"] != "activity"));
        for kind in [
            "reasoning",
            "agent_message",
            "command_execution",
            "question",
            "file_change",
        ] {
            assert!(
                events
                    .iter()
                    .any(|e| e["type"] == "item" && e["item"]["type"] == kind),
                "{kind}"
            );
        }
        assert!(events
            .iter()
            .any(|e| e["type"] == "delta" && e["text"] == "完成"));
    }
    #[tokio::test]
    async fn direct_mode_continues_after_an_unadvertised_question() {
        let dir = tempfile::tempdir().unwrap();
        let (origin, seen) = serve(vec![
            stream(vec![json!({"choices":[{"delta":{"tool_calls":[{"id":"q","function":{
                "name":"request_user_input","arguments":json!({"questions":[{"id":"q","question":"Pick?"}]}).to_string()
            }}]},"finish_reason":"tool_calls"}]})]),
            stream(vec![json!({"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]})]),
        ]).await;
        let (mut session, mut opts, prep) = test_session(dir.path(), origin, "deepseek");
        opts.clarify = Some(false);
        let (_tx, stop) = oneshot::channel();
        let (_, answers) = mpsc::unbounded_channel();
        let ch = Channel::new(|_| Ok(()));
        let result = drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut session, &ch, stop, answers).await.unwrap();
        assert!(matches!(result, Outcome::Done));
        assert!(session.turns[0].items.iter().all(|item| item["type"] != "question"));
        let requests = seen.await.unwrap();
        assert!(!body(&requests[0])["tools"].to_string().contains("request_user_input"));
        assert_eq!(body(&requests[1])["messages"][3]["content"],
            "Direct execution mode is active: choose the most reasonable default and proceed without asking the user");
    }

    #[tokio::test]
    async fn responses_and_messages_replay_tool_ids_and_stream_text() {
        let dir = tempfile::tempdir().unwrap();
        for vendor in ["openai", "anthropic", "gemini"] {
            let (a, b) = if vendor == "openai" {
                (
                    vec![
                        json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"one","name":"list_files"}}),
                        json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{}"}),
                        json!({"type":"response.completed"}),
                    ],
                    vec![
                        json!({"type":"response.output_text.delta","delta":"done"}),
                        json!({"type":"response.completed"}),
                    ],
                )
            } else {
                (
                    vec![
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}),
                        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"inspect"}}),
                        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signed"}}),
                        json!({"type":"content_block_stop","index":0}),
                        json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"one","name":"list_files","input":{}}}),
                        json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}),
                        json!({"type":"message_stop"}),
                    ],
                    vec![
                        json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"done"}}),
                        json!({"type":"message_stop"}),
                    ],
                )
            };
            let (origin, seen) = serve(vec![stream(a), stream(b)]).await;
            let (mut session, mut opts, prep) = test_session(dir.path(), origin, vendor);
            opts.clarify = Some(false);
            let (_tx, stop) = oneshot::channel();
            let (_, rx) = mpsc::unbounded_channel();
            let ch = Channel::new(|_| Ok(()));
            assert!(matches!(
                drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut session, &ch, stop, rx)
                    .await
                    .unwrap(),
                Outcome::Done
            ));
            let requests = seen.await.unwrap();
            let request = body(&requests[0]);
            let instructions = if vendor == "openai" { &request["instructions"] } else { &request["system"] };
            let instruction_text = instructions.as_str().or_else(|| instructions[0]["text"].as_str()).unwrap();
            assert!(instruction_text.contains("Make reasonable assumptions"));
            let tools = request["tools"].as_array().unwrap();
            assert_eq!(tools.len(), 12);
            assert!(tools.iter().all(|tool| tool["name"] != "request_user_input"));
            assert!(tools.iter().any(|tool| tool["name"] == "exec"));
            assert_eq!(session.turns[0].items[usize::from(vendor != "openai")]["kind"], "list");
            if vendor == "openai" {
                assert!(requests[0].starts_with("POST /v1/responses "));
                assert_eq!(body(&requests[1])["input"][2]["call_id"], "one");
            } else {
                assert!(requests[0].starts_with("POST /v1/messages "));
                assert_eq!(body(&requests[1])["messages"][1]["content"][0],
                    json!({"type":"thinking","thinking":"inspect","signature":"signed"}));
                assert_eq!(
                    body(&requests[1])["messages"][2]["content"][0]["tool_use_id"],
                    "one"
                );
            }
            assert_eq!(session.turns[0].items.last().unwrap()["text"], "done");
        }
    }
    #[tokio::test]
    async fn stop_expires_open_question() {
        let dir = tempfile::tempdir().unwrap();
        let (origin,seen)=serve(vec![stream(vec![json!({"choices":[{"delta":{"tool_calls":[{"id":"q","function":{
            "name":"request_user_input","arguments":json!({"questions":[{"id":"q","question":"pick"}]}).to_string()}}]},"finish_reason":"tool_calls"}]})])]).await;
        let (mut session, opts, prep) = test_session(dir.path(), origin, "deepseek");
        let (tx, stop) = oneshot::channel();
        let tx = Mutex::new(Some(tx));
        let (_tx, rx) = mpsc::unbounded_channel();
        let ch = Channel::new(move |body| {
            let tauri::ipc::InvokeResponseBody::Json(raw) = body else { unreachable!() };
            let event: Value = serde_json::from_str(&raw).unwrap();
            if event["item"]["status"] == "pending" {
                tx.lock().unwrap().take().unwrap().send(()).unwrap();
            }
            Ok(())
        });
        assert!(matches!(
            drive_at(dir.path(), &opts, &prep, &reservation(&opts, &prep), &mut session, &ch, stop, rx)
                .await
                .unwrap(),
            Outcome::Stopped
        ));
        assert_eq!(session.turns[0].items[0]["status"], "expired");
        seen.await.unwrap();
    }
    #[test]
    fn explicit_reference_is_exact_and_does_not_extend_to_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let h = dir.path().canonicalize().unwrap();
        let outside = h.join("external.txt").display().to_string();
        let work = h.join("project");
        assert!(target(&work, "test", "../external.txt").is_err());
        assert!(target(&work, &outside, &outside).is_ok());
        assert!(target(&work, &outside, &format!("{outside}.other")).is_err());
        assert!(target(&work, "test", "nested/.env").is_err());
    }
}
