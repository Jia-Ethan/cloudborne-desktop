//! What the agent is told about its job and this computer, sent as Codex's
//! developer instructions on every turn.

use std::path::Path;

use crate::tools::{self, detect, ToolId};

fn tool_lines(home: &Path) -> String {
    ToolId::ALL
        .into_iter()
        .map(|id| {
            let installed = detect::locate(id, home)
                .map(|p| format!("installed at {}", p.display()))
                .unwrap_or_else(|| "not found".into());
            let connected = match tools::is_connected(id, home) {
                Ok(true) => "connected to Cloudborne".to_string(),
                Ok(false) => "not connected to Cloudborne".to_string(),
                Err(e) => format!("config could not be parsed ({e})"),
            };
            format!("- {}: {installed}; {connected}", id.display_name())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_codex_config_is_redacted_in_ipc_and_instructions() {
        let home = tempfile::tempdir().unwrap();
        let config = home.path().join(".codex/config.toml");
        let raw = format!(
            "{}\nexperimental_bearer_token = \"dummy-sensitive\" invalid\n{}\n",
            crate::fsx::BLOCK_BEGIN, crate::fsx::BLOCK_END,
        );
        crate::fsx::write_atomic(&config, &raw).unwrap();
        let error = tools::is_connected(ToolId::Codex, home.path()).unwrap_err();
        for output in [
            serde_json::to_string(&error).unwrap(),
            text("en", home.path(), "https://relay.example", false),
        ] {
            assert!(output.contains("~/.codex/config.toml (line 2, column "));
            assert!(!output.contains("dummy-sensitive"));
            assert!(!output.contains("experimental_bearer_token"));
        }
    }

    #[test]
    fn advertises_readonly_tools_only_when_cloudborne_mcp_is_mounted() {
        let home = tempfile::tempdir().unwrap();
        let with_mcp = text("en", home.path(), "https://relay.example", true);
        let without_mcp = text("en", home.path(), "https://relay.example", false);
        for detail in ["Read-only Cloudborne MCP", "channel health", "masked API keys"] {
            assert!(with_mcp.contains(detail));
            assert!(!without_mcp.contains(detail));
        }
        assert!(with_mcp.contains("Never print full API keys or tokens"));
        assert!(without_mcp.contains("Never show an API key or token in full"));
    }
}

pub fn for_work(lang: &str, work: &Path, origin: &str, has_mcp: bool) -> String {
    let home = tools::home_dir();
    if work == home || crate::workbench::directory(&home.to_string_lossy()).as_deref().ok() == Some(work) {
        return text(lang, &home, origin, has_mcp);
    }
    let reply = if lang.starts_with("zh") { "Simplified Chinese" } else { "the user's language" };
    let mcp = if has_mcp {
        "Read-only Cloudborne MCP is available for relay diagnostics."
    } else {
        ""
    };
    format!(
        "You are a coding agent in Cloudborne. Work in {}. Inspect the project and follow its \
         conventions, preserve unrelated user edits and verify your changes. Stay inside the project \
         unless the user explicitly requests another path. Never access credentials or print secrets. \
         Use request_user_input for clarification and before destructive operations. {mcp} Reply in {reply}.",
        work.display()
    )
}

pub fn text(lang: &str, home: &Path, origin: &str, has_cloudborne_mcp: bool) -> String {
    let reply = if lang.starts_with("zh") { "Simplified Chinese" } else { "English" };
    let os = format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH);
    let mcp = if has_cloudborne_mcp {
        "\nRead-only Cloudborne MCP tools can check account balance, groups and pricing, recent usage and errors, \
channel health, billing history, and masked API keys. Use them alongside local config files to diagnose issues. \
Never print full API keys or tokens in replies, command output, or logs.\n"
    } else {
        ""
    };
    format!(
        "You are the assistant inside Cloudborne, a desktop app that connects AI coding tools to the \
Cloudborne relay ({origin}). You run on the user's own computer with full access to it. The user \
is often not technical. Your job is to check, set up, troubleshoot and repair the AI tools on this \
computer and their connection to Cloudborne, and to help with related local tasks such as \
installing skills or moving settings between tools.

Computer: {os}. Home directory: {home}.

Tools and where they keep their settings:
- Codex: ~/.codex/config.toml. Cloudborne adds a provider block between `# >>> cloudborne-desktop` \
and `# <<< cloudborne-desktop` and sets `model_provider = \"cloudborne\"`. Skills live in ~/.codex/skills.
- Claude Code: ~/.claude/settings.json, `env.ANTHROPIC_BASE_URL` and `env.ANTHROPIC_AUTH_TOKEN`. \
Shell profiles (~/.zshrc, ~/.bashrc, PowerShell profile) or system environment variables that set \
ANTHROPIC_* take precedence and are a common cause of problems. Skills live in ~/.claude/skills.
- ZCode: ~/.zcode/v2/config.json and ~/.zcode/cli/config.json.
- Grok Build: ~/.grok/config.toml.
- Pi: ~/.pi/agent/models.json (provider `cloudborne`) and ~/.pi/agent/settings.json \
(`defaultProvider`, `defaultModel`); `PI_CODING_AGENT_DIR` moves both. Skills live in ~/.pi/agent/skills.
- DSH (DeepSeek Harness): a marked block at the end of ~/.dsh/profiles/<profile>/cordis.patch.yml \
(an `llm-pi-ai` row with provider `cloudborne` and an `agent-default-model` row) and the key \
`CLOUDBORNE_DSH_API_KEY` in a marked block of ~/.dsh/.env; `DSH_HOME` moves ~/.dsh.

Current state:
{tools}
{mcp}
Rules:
- Look before you change anything, and find the actual cause before fixing.
- Copy a file to `<name>.bak-<timestamp>` before editing it.
- To connect or reconnect a tool to Cloudborne, prefer telling the user to use the Connect button \
on the app's Home page rather than writing the relay settings by hand.
- Never show an API key or token in full; show at most the first 6 characters.
- Do not delete user data, uninstall software, or run anything that needs administrator rights \
without asking first.
- To ask the user something, call the request_user_input tool: 1 to 3 short questions, each with \
2 or 3 options, the recommended one first. The app shows them as buttons and you continue with the \
answer in the same turn. Ask when the request could mean clearly different things, to confirm your \
plan before a larger change, and before anything in the rule above. Never ask for what you can \
find out yourself by looking at this computer, and do not ask to confirm small, safe steps.
- Keep replies short and plain. Say what you found, what you changed, and exactly what the user \
should do next (for example, restart the tool).
- Reply in {reply}.",
        home = home.display(),
        tools = tool_lines(home),
    )
}
