use super::{protocol::Call, PermissionMode};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::Path};

#[derive(Default)]
pub(super) struct Guardrails {
    seen: HashMap<[u8; 32], usize>,
    failed: usize,
    nudged: bool,
    extended_checks: usize,
}

fn changes(items: &[Value]) -> impl Iterator<Item = &str> {
    items
        .iter()
        .filter(|i| i["type"] == "file_change" && i["status"] == "completed")
        .flat_map(|i| i["changes"].as_array().into_iter().flatten())
        .filter_map(|c| c["path"].as_str())
}

fn code(path: &str) -> bool {
    matches!(
        Path::new(path)
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "rs" | "js"
            | "jsx"
            | "ts"
            | "tsx"
            | "mjs"
            | "cjs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "h"
            | "cpp"
            | "hpp"
            | "cs"
            | "rb"
            | "swift"
            | "php"
            | "vue"
            | "svelte"
            | "html"
            | "css"
            | "scss"
            | "sh"
            | "ps1"
            | "sql"
            | "dart"
            | "scala"
            | "lua"
    )
}

impl Guardrails {
    pub fn observe(&mut self, call: &Call, output: &str) -> bool {
        if output.starts_with("Skipped due") {
            return false;
        }
        let mut value = serde_json::from_str::<Value>(&call.args)
            .unwrap_or_else(|_| Value::String(call.args.trim().into()));
        value.sort_all_objects();
        let id: [u8; 32] = Sha256::digest(serde_json::to_vec(&(&call.name, value)).unwrap()).into();
        let n = self.seen.entry(id).or_default();
        *n += 1;
        let failure = output.starts_with("Tool error:")
            || output.starts_with("User declined")
            || (matches!(call.name.as_str(), "exec" | "exec_command" | "run_command")
                && serde_json::from_str::<Value>(output)
                    .ok()
                    .is_some_and(|v| v["exit_code"] != 0));
        self.failed = if failure { self.failed + 1 } else { 0 };
        *n >= 3 || self.failed >= 3
    }
    pub fn anchor(round: usize, items: &[Value]) -> Option<String> {
        if round < 5 || (round - 5) % 4 != 0 {
            return None;
        }
        let todos = items
            .iter()
            .rev()
            .find(|i| i["type"] == "todo_list")
            .and_then(|i| i["items"].as_array())
            .into_iter()
            .flatten()
            .filter(|t| t["completed"] != true)
            .filter_map(|t| t["text"].as_str())
            .take(8)
            .map(|s| s.chars().take(100).collect::<String>())
            .collect::<Vec<_>>();
        let paths = changes(items)
            .take(12)
            .map(|p| p.chars().take(120).collect::<String>())
            .collect::<Vec<_>>();
        if paths.is_empty() && todos.is_empty() {
            return None;
        }
        Some(format!(
            "Pending: {}. Changed files: {}.",
            todos.join(", "),
            paths.join(", ")
        ))
    }
    pub fn verify(
        &mut self,
        round: usize,
        mode: PermissionMode,
        commands: &[String],
        items: &[Value],
    ) -> Option<String> {
        if self.nudged || round >= 50 || mode == PermissionMode::Ask || commands.is_empty() {
            return None;
        }
        let start = items
            .iter()
            .rposition(|i| i["type"] == "command_execution")
            .map_or(0, |n| n + 1);
        if !changes(&items[start..]).any(code) {
            return None;
        }
        self.nudged = true;
        Some(format!("Code changed since the last command. Verify now with an appropriate check ({}) unless the user prohibited execution. Report the result or why verification is unavailable.",commands.join(", ")))
    }
    pub fn verify_for_effort(&mut self, round: usize, mode: PermissionMode, commands: &[String], items: &[Value], effort: &str) -> Option<String> {
        if effort != "ultra" { return self.verify(round, mode, commands, items); }
        if self.extended_checks >= 2 || round >= 140 || mode == PermissionMode::Ask || commands.is_empty() { return None; }
        let start = items.iter().rposition(|i| i["type"] == "command_execution").map_or(0, |n| n + 1);
        if !changes(&items[start..]).any(code) { return None; }
        self.extended_checks += 1;
        Some(format!("Persistence Mode verification {} of 2. Code changed since the last command. Run an appropriate check ({}) and report the result.", self.extended_checks, commands.join(", ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn repeat_failure_and_attention_are_independent() {
        let mut g = Guardrails::default();
        let mut c = Call {
            name: "grep".into(),
            args: r#"{"query":"x","path":"."}"#.into(),
            ..Default::default()
        };
        assert!(!g.observe(&c, "ok"));
        assert!(!g.observe(&c, "ok"));
        c.args = r#"{ "path":".", "query":"x" }"#.into();
        assert!(g.observe(&c, "ok"));
        for i in 1..=3 {
            c.args = i.to_string();
            assert_eq!(g.observe(&c, "Tool error: failed"), i == 3);
        }
        let items = [
            json!({"type":"file_change","status":"completed","changes":[{"path":"lib.rs"}]}),
            json!({"type":"todo_list","items":[{"text":"verify","completed":false},{"text":"finished","completed":true}]}),
        ];
        assert!(Guardrails::anchor(4, &items).is_none());
        for n in [5, 9, 13] {
            let anchor = Guardrails::anchor(n, &items).unwrap();
            assert!(
                anchor.contains("lib.rs")
                    && anchor.contains("verify")
                    && !anchor.contains("finished")
            );
        }
    }
    #[test]
    fn verify_only_once_after_last_code_edit() {
        use PermissionMode::*;
        let mut g = Guardrails::default();
        let commands = ["cargo test".to_owned()];
        let mut items =
            vec![json!({"type":"file_change","status":"completed","changes":[{"path":"lib.rs"}]})];
        assert!(g.verify(1, Ask, &commands, &items).is_none());
        assert!(g.verify(1, Full, &[], &items).is_none());
        assert!(g.verify(50, Workspace, &commands, &items).is_none());
        items.push(json!({"type":"command_execution"}));
        assert!(g.verify(1, Workspace, &commands, &items).is_none());
        items.push(items[0].clone());
        assert!(g
            .verify(2, Workspace, &commands, &items)
            .unwrap()
            .contains("cargo test"));
        assert!(g.verify(3, Full, &commands, &items).is_none());
    }

    #[test]
    fn ultra_persistence_allows_two_verification_reminders_up_to_round_140() {
        use PermissionMode::*;
        let mut g = Guardrails::default();
        let commands = ["cargo test".to_owned()];
        let items = vec![json!({"type":"file_change","status":"completed","changes":[{"path":"lib.rs"}]})];
        assert!(g.verify_for_effort(60, Workspace, &commands, &items, "medium").is_none());
        let first = g.verify_for_effort(60, Workspace, &commands, &items, "ultra").unwrap();
        assert!(first.contains("1 of 2"));
        let second = g.verify_for_effort(139, Workspace, &commands, &items, "ultra").unwrap();
        assert!(second.contains("2 of 2"));
        assert!(g.verify_for_effort(139, Workspace, &commands, &items, "ultra").is_none());
        let mut g2 = Guardrails::default();
        assert!(g2.verify_for_effort(140, Workspace, &commands, &items, "ultra").is_none());
    }
}
