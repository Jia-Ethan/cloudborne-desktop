//! Wire adapters for the built-in agent. Only the current turn needs provider
//! tool call IDs, signatures and reasoning context. Keep them out of history.
use super::{store, Prepared, SendOptions};
use crate::error::{Error, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Duration};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Session {
        workdir: Option<String>,
        base_workdir: Option<String>,
        worktree_branch: Option<String>,
        harness: Option<String>,
        model: Option<String>,
    },
    /// The Codex runtime is being downloaded; `percent` is None before the size is known.
    Runtime { percent: Option<u8> },
    Item { item: Value },
    /// Streamed text for an item: `field` of the item with `id` grows by
    /// `text`, and the item is created with `item_type` if it isn't there yet.
    Delta { id: String, item_type: &'static str, field: &'static str, text: String },
    Done,
    Stopped,
    Failed { kind: &'static str, message: String },
}

impl Event {
    pub(super) fn session(s: &store::Session) -> Self {
        Self::Session {
            workdir: s.workdir.clone(),
            base_workdir: s.base_workdir.clone(),
            worktree_branch: s.worktree_branch.clone(),
            harness: s.harness.clone(),
            model: s.model.clone(),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Wire {
    Chat,
    Responses,
    Messages,
}

fn specs(wire: Wire) -> Vec<Value> {
    let path = json!({"type":"string","description":"Path relative to project root"});
    let questions = json!({"type":"array","items":{"type":"object","required":["id","question"],"properties":{
        "id":{"type":"string"},"header":{"type":"string"},"question":{"type":"string"},
        "options":{"type":"array","items":{"type":"object","required":["label"],"properties":{"label":{"type":"string"},"description":{"type":"string"}}}}
    }}});
    [
        ("list_files","List one project directory",json!({"path":path}),vec![]),
        ("read_file","Read a project text file",json!({"path":path}),vec!["path"]),
        ("write_file","Create or replace a project text file",json!({"path":path,"content":{"type":"string"}}),vec!["path","content"]),
        ("exec","Run a terminal command in the project with user confirmation",json!({"command":{"type":"string"}}),vec!["command"]),
        ("request_user_input","Ask the user to clarify a choice",json!({"questions":questions}),vec!["questions"]),
    ].into_iter().map(|(name,description,properties,required)|{
        let schema=json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        match wire{
            Wire::Chat=>json!({"type":"function","function":{"name":name,"description":description,"parameters":schema}}),
            Wire::Responses=>json!({"type":"function","name":name,"description":description,"parameters":schema,"strict":false}),
            Wire::Messages=>json!({"name":name,"description":description,"input_schema":schema}),
        }
    }).collect()
}
fn invalid() -> Error {
    Error::Api("Invalid or incomplete relay stream".into())
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

#[derive(Default)]
pub(super) struct Call {
    pub id: String,
    pub name: String,
    pub args: String,
}

#[derive(Default)]
pub(super) struct Reply {
    pub text: String,
    pub reasoning: String,
    pub calls: BTreeMap<u64, Call>,
    signature: String,
    response_items: Vec<Value>,
    complete: bool,
}

impl Wire {
    pub fn for_vendor(vendor: &str) -> Self {
        match vendor {
            "openai" | "grok" => Self::Responses,
            "anthropic" => Self::Messages,
            _ => Self::Chat,
        }
    }
    pub fn history(self, session: &store::Session, opts: &SendOptions) -> Result<Vec<Value>> {
        let mut history = vec![];
        for turn in session.turns.iter().rev().skip(1).take(12).rev() {
            let reply = turn
                .items
                .iter()
                .filter(|i| i["type"] == "agent_message")
                .map(|i| s(&i["text"]))
                .collect::<Vec<_>>()
                .join("\n");
            if !reply.is_empty() {
                history.push(json!({"role":"user","content":turn.prompt}));
                history.push(json!({"role":"assistant","content":reply}));
            }
        }
        let mut content = json!(opts.prompt);
        if !opts.images.is_empty() {
            let mut parts = vec![
                json!({"type":if self==Self::Responses{"input_text"}else{"text"},"text":opts.prompt}),
            ];
            for image in &opts.images {
                let (prefix, data) = image.data.split_once(";base64,").ok_or_else(invalid)?;
                let mime = prefix
                    .strip_prefix("data:")
                    .filter(|m| m.starts_with("image/"))
                    .ok_or_else(invalid)?;
                parts.push(match self{
                    Self::Chat=>json!({"type":"image_url","image_url":{"url":image.data}}),
                    Self::Responses=>json!({"type":"input_image","image_url":image.data}),
                    Self::Messages=>json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}}),
                });
            }
            content = Value::Array(parts);
        }
        history.push(json!({"role":"user","content":content}));
        Ok(history)
    }
    pub async fn stream(
        self,
        prep: &Prepared,
        opts: &SendOptions,
        history: &[Value],
        mut emit: impl FnMut(&'static str, &str),
    ) -> Result<Reply> {
        let system=format!("You are a coding agent working in {}. Inspect files before editing. Use the provided tools for all changes. Stay within the project unless the user explicitly names an outside path. Never access credentials or print secrets. Answer in {}.",opts.workdir.as_deref().unwrap_or("."),opts.lang);
        let tools = specs(self);
        let mut body = json!({"model":opts.model,"tools":tools,"stream":true});
        let path = match self {
            Self::Chat => {
                let mut messages = vec![json!({"role":"system","content":system})];
                messages.extend_from_slice(history);
                body["messages"] = Value::Array(messages);
                "/v1/chat/completions"
            }
            Self::Responses => {
                body["input"] = json!(history);
                body["instructions"] = system.into();
                body["store"] = false.into();
                if prep.vendor == "openai" {
                    body["include"] = json!(["reasoning.encrypted_content"]);
                    body["reasoning"] = json!({"summary":"auto"});
                    if matches!(opts.effort.as_str(), "low" | "medium" | "high" | "xhigh") {
                        body["reasoning"]["effort"] = opts.effort.clone().into();
                    }
                }
                "/v1/responses"
            }
            Self::Messages => {
                body["system"] = system.into();
                body["max_tokens"] = 16384.into();
                body["messages"] = json!(history);
                "/v1/messages"
            }
        };
        let mut req = prep
            .http
            .post(format!("{}{path}", prep.owner.origin.trim_end_matches('/')))
            .timeout(Duration::from_secs(300))
            .header("accept", "text/event-stream")
            .json(&body);
        if self == Self::Messages {
            req = req
                .header("anthropic-version", "2023-06-01")
                .header("x-api-key", &prep.api_key);
        } else {
            req = req.bearer_auth(&prep.api_key);
        }
        let mut res = req
            .send()
            .await
            .map_err(|e| Error::Network(e.to_string()))?;
        if !res.status().is_success() {
            return Err(Error::Api(format!("Relay HTTP {}", res.status())));
        }
        let mut reply = Reply::default();
        let mut buffer = vec![];
        let mut total = 0;
        let mut data = String::new();
        loop {
            let chunk = res
                .chunk()
                .await
                .map_err(|e| Error::Network(e.to_string()))?;
            if let Some(bytes) = &chunk {
                total += bytes.len();
                if total > 16 * 1024 * 1024 {
                    return Err(Error::Api("Stream exceeded size limit".into()));
                }
                buffer.extend_from_slice(bytes);
            } else {
                buffer.extend_from_slice(b"\n\n");
            }
            let mut consumed = 0;
            while let Some(n) = buffer[consumed..].iter().position(|b| *b == b'\n') {
                let line = std::str::from_utf8(&buffer[consumed..consumed + n])
                    .map_err(|_| invalid())?
                    .trim_end_matches('\r');
                consumed += n + 1;
                if let Some(value) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(value.trim_start());
                } else if line.starts_with('{') {
                    data.push_str(line);
                } else if !line.is_empty() {
                    continue;
                }
                if !line.is_empty() || data.is_empty() {
                    continue;
                }
                if data.trim() == "[DONE]" {
                    reply.complete = true;
                    break;
                }
                let v: Value = serde_json::from_str(&data).map_err(|_| invalid())?;
                data.clear();
                reply.accept(self, &v, &mut emit)?;
                if reply.complete {
                    break;
                }
            }
            buffer.drain(..consumed);
            if reply.complete || chunk.is_none() {
                break;
            }
        }
        if !reply.complete
            || (reply.text.is_empty() && reply.calls.is_empty())
            || reply
                .calls
                .values()
                .any(|c| c.id.is_empty() || c.name.is_empty())
        {
            return Err(invalid());
        }
        Ok(reply)
    }

    pub fn follow(self, history: &mut Vec<Value>, reply: &Reply, results: &[String]) -> Result<()> {
        let calls = reply.calls.values();
        match self {
            Self::Chat => {
                let functions:Vec<_>=calls.clone().map(|c|json!({"id":c.id,"type":"function","function":{"name":c.name,"arguments":c.args}})).collect();
                let mut msg =
                    json!({"role":"assistant","content":reply.text,"tool_calls":functions});
                if !reply.reasoning.is_empty() {
                    msg["reasoning_content"] = reply.reasoning.clone().into();
                }
                history.push(msg);
                for (c, result) in calls.zip(results) {
                    history.push(json!({"role":"tool","tool_call_id":c.id,"content":result}));
                }
            }
            Self::Responses => {
                history.extend(reply.response_items.iter().cloned());
                for (c, result) in calls.zip(results) {
                    if !reply.response_items.iter().any(|v| v["call_id"] == c.id) {
                        history.push(json!({"type":"function_call","call_id":c.id,"name":c.name,"arguments":c.args}));
                    }
                    history.push(
                        json!({"type":"function_call_output","call_id":c.id,"output":result}),
                    );
                }
            }
            Self::Messages => {
                let mut blocks = vec![];
                if !reply.signature.is_empty() {
                    blocks.push(json!({"type":"thinking","thinking":reply.reasoning,"signature":reply.signature}));
                }
                if !reply.text.is_empty() {
                    blocks.push(json!({"type":"text","text":reply.text}));
                }
                let mut outputs = vec![];
                for (c, result) in calls.zip(results) {
                    let args: Value = serde_json::from_str(&c.args).map_err(|_| invalid())?;
                    blocks.push(json!({"type":"tool_use","id":c.id,"name":c.name,"input":args}));
                    outputs.push(json!({"type":"tool_result","tool_use_id":c.id,"content":result}));
                }
                history.push(json!({"role":"assistant","content":blocks}));
                history.push(json!({"role":"user","content":outputs}));
            }
        }
        Ok(())
    }
}

impl Reply {
    fn accept(
        &mut self,
        wire: Wire,
        v: &Value,
        emit: &mut impl FnMut(&'static str, &str),
    ) -> Result<()> {
        let kind = s(&v["type"]);
        if !v["error"].is_null()
            || matches!(kind, "response.failed" | "response.incomplete" | "error")
        {
            return Err(invalid());
        }
        let mut text = "";
        let mut thinking = "";
        match wire {
            Wire::Chat => {
                let choice = &v["choices"][0];
                let d = if choice["delta"].is_object() {
                    &choice["delta"]
                } else {
                    &choice["message"]
                };
                text = s(&d["content"]);
                thinking = s(&d["reasoning_content"]);
                for (i, t) in d["tool_calls"].as_array().into_iter().flatten().enumerate() {
                    let call = self
                        .calls
                        .entry(t["index"].as_u64().unwrap_or(i as u64))
                        .or_default();
                    if let Some(id) = t["id"].as_str() {
                        call.id = id.into();
                    }
                    call.name.push_str(s(&t["function"]["name"]));
                    call.args.push_str(s(&t["function"]["arguments"]));
                }
                if matches!(s(&choice["finish_reason"]), "length" | "content_filter") {
                    return Err(invalid());
                }
                self.complete = matches!(s(&choice["finish_reason"]), "stop" | "tool_calls");
            }
            Wire::Responses => {
                let index = v["output_index"].as_u64().unwrap_or(0);
                match kind {
                    "response.output_text.delta" => text = s(&v["delta"]),
                    "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                        thinking = s(&v["delta"])
                    }
                    "response.function_call_arguments.delta" => self
                        .calls
                        .entry(index)
                        .or_default()
                        .args
                        .push_str(s(&v["delta"])),
                    "response.function_call_arguments.done" => {
                        if let Some(args) = v["arguments"].as_str() {
                            self.calls.entry(index).or_default().args = args.into();
                        }
                    }
                    "response.output_item.added" | "response.output_item.done" => {
                        let item = &v["item"];
                        if item["type"] == "function_call" {
                            let call = self.calls.entry(index).or_default();
                            if let Some(id) = item["call_id"].as_str() {
                                call.id = id.into();
                            }
                            if let Some(name) = item["name"].as_str() {
                                call.name = name.into();
                            }
                            if let Some(args) = item["arguments"].as_str().filter(|a| !a.is_empty())
                            {
                                call.args = args.into();
                            }
                        }
                        if kind == "response.output_item.done" {
                            self.response_items.push(item.clone());
                        }
                    }
                    "response.completed" => {
                        self.complete = true;
                        if let Some(items) = v["response"]["output"].as_array() {
                            self.response_items = items.clone();
                            for (i, item) in items.iter().enumerate() {
                                if item["type"] == "function_call"
                                    && !self.calls.values().any(|c| c.id == item["call_id"])
                                {
                                    self.calls.insert(
                                        i as u64,
                                        Call {
                                            id: s(&item["call_id"]).into(),
                                            name: s(&item["name"]).into(),
                                            args: s(&item["arguments"]).into(),
                                        },
                                    );
                                }
                                if self.text.is_empty() && item["type"] == "message" {
                                    text = s(&item["content"][0]["text"]);
                                }
                            }
                        }
                    }
                    _ => (),
                }
            }
            Wire::Messages => {
                let index = v["index"].as_u64().unwrap_or(0);
                let d = &v["delta"];
                match kind {
                    "content_block_start" => {
                        let b = &v["content_block"];
                        if b["type"] == "tool_use" {
                            let args = if b["input"].as_object().is_some_and(|v| !v.is_empty()) {
                                b["input"].to_string()
                            } else {
                                String::new()
                            };
                            self.calls.insert(
                                index,
                                Call {
                                    id: s(&b["id"]).into(),
                                    name: s(&b["name"]).into(),
                                    args,
                                },
                            );
                        }
                        text = s(&b["text"]);
                    }
                    "content_block_delta" => match s(&d["type"]) {
                        "text_delta" => text = s(&d["text"]),
                        "thinking_delta" => thinking = s(&d["thinking"]),
                        "signature_delta" => self.signature.push_str(s(&d["signature"])),
                        "input_json_delta" => self
                            .calls
                            .get_mut(&index)
                            .ok_or_else(invalid)?
                            .args
                            .push_str(s(&d["partial_json"])),
                        _ => (),
                    },
                    "content_block_stop" => {
                        if let Some(call) = self.calls.get_mut(&index) {
                            if call.args.is_empty() {
                                call.args = "{}".into();
                            }
                        }
                    }
                    "message_delta" if d["stop_reason"] == "max_tokens" => return Err(invalid()),
                    "message_stop" => self.complete = true,
                    _ => (),
                }
            }
        }
        if !thinking.is_empty() {
            self.reasoning.push_str(thinking);
            emit("reasoning", thinking);
        }
        if !text.is_empty() {
            self.text.push_str(text);
            emit("agent_message", text);
        }
        Ok(())
    }
}
