use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::BridgeError;
use crate::private_file;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpClientRegistrationStatus {
    pub client: String,
    pub label: String,
    pub config_path: PathBuf,
    pub registered: bool,
    pub daemon_command: String,
}

/// Inspects Claude Code and Codex local MCP configs across macOS, Windows, and Linux.
pub fn inspect_mcp_registrations(
    home_dir: &Path,
    daemon_command: &str,
) -> Vec<McpClientRegistrationStatus> {
    let claude_path = home_dir.join(".claude.json");
    let codex_path = home_dir.join(".codex").join("config.toml");

    vec![
        McpClientRegistrationStatus {
            client: "claude_code".to_owned(),
            label: "Claude Code".to_owned(),
            registered: is_claude_registered(&claude_path),
            config_path: claude_path,
            daemon_command: daemon_command.to_owned(),
        },
        McpClientRegistrationStatus {
            client: "codex".to_owned(),
            label: "Codex".to_owned(),
            registered: is_codex_registered(&codex_path),
            config_path: codex_path,
            daemon_command: daemon_command.to_owned(),
        },
    ]
}

/// Idempotently registers `veon-daemon mcp` into Claude Code (`~/.claude.json`) or Codex (`~/.codex/config.toml`).
pub fn register_mcp_client(
    home_dir: &Path,
    client: &str,
    daemon_command: &str,
) -> Result<McpClientRegistrationStatus, BridgeError> {
    let cmd = daemon_command.trim();
    if cmd.is_empty() {
        return Err(BridgeError::Internal(
            "veon-daemon command path cannot be empty".to_owned(),
        ));
    }
    match client {
        "claude_code" => {
            let path = home_dir.join(".claude.json");
            register_claude_json(&path, cmd)?;
            Ok(McpClientRegistrationStatus {
                client: "claude_code".to_owned(),
                label: "Claude Code".to_owned(),
                config_path: path,
                registered: true,
                daemon_command: cmd.to_owned(),
            })
        }
        "codex" => {
            let path = home_dir.join(".codex").join("config.toml");
            register_codex_toml(&path, cmd)?;
            Ok(McpClientRegistrationStatus {
                client: "codex".to_owned(),
                label: "Codex".to_owned(),
                config_path: path,
                registered: true,
                daemon_command: cmd.to_owned(),
            })
        }
        other => Err(BridgeError::Internal(format!(
            "unsupported MCP client: {other}"
        ))),
    }
}

/// Resolves `veon-daemon` executable path cross-platform (`.exe` on Windows).
pub fn resolve_veon_daemon_command() -> String {
    let bin_name = if cfg!(windows) {
        "veon-daemon.exe"
    } else {
        "veon-daemon"
    };
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(bin_name);
        if sibling.is_file() {
            return sibling.to_string_lossy().to_string();
        }
        // Workspace dev builds place `veon-desktop` under `apps/desktop/src-tauri/target/{debug,release}`
        // while `veon-daemon` is built in the repository root `target/{debug,release}`.
        for ancestor in dir.ancestors().skip(1).take(6) {
            for profile in ["debug", "release"] {
                let candidate = ancestor.join("target").join(profile).join(bin_name);
                if candidate.is_file() {
                    return candidate.to_string_lossy().to_string();
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        for sub in [[".local", "bin"], [".cargo", "bin"]] {
            let candidate = home.join(sub[0]).join(sub[1]).join(bin_name);
            if candidate.is_file() {
                return candidate.to_string_lossy().to_string();
            }
        }
    }
    bin_name.to_owned()
}

fn is_claude_registered(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    val.get("mcpServers").and_then(|s| s.get("veon")).is_some()
}

fn register_claude_json(path: &Path, daemon_command: &str) -> Result<(), BridgeError> {
    let mut root: Value = if path.exists() {
        let raw = fs::read_to_string(path)?;
        backup_file(path, &raw)?;
        serde_json::from_str(&raw)
            .map_err(|e| BridgeError::Internal(format!("invalid ~/.claude.json: {e}")))?
    } else {
        json!({})
    };
    let Some(obj) = root.as_object_mut() else {
        return Err(BridgeError::Internal(
            "~/.claude.json root must be a JSON object".to_owned(),
        ));
    };
    let servers = obj
        .entry("mcpServers".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(map) = servers.as_object_mut() else {
        return Err(BridgeError::Internal(
            "mcpServers in ~/.claude.json must be an object".to_owned(),
        ));
    };
    map.insert(
        "veon".to_owned(),
        json!({
            "command": daemon_command,
            "args": ["mcp"],
        }),
    );
    let formatted = serde_json::to_string_pretty(&root)
        .map_err(|e| BridgeError::Internal(format!("serialize ~/.claude.json failed: {e}")))?;
    Ok(private_file::replace(path, &formatted)?)
}

fn is_codex_registered(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    raw.lines().any(|line| line.trim() == "[mcp_servers.veon]")
}

fn register_codex_toml(path: &Path, daemon_command: &str) -> Result<(), BridgeError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let existing = if path.exists() {
        let raw = fs::read_to_string(path)?;
        backup_file(path, &raw)?;
        raw
    } else {
        String::new()
    };

    let escaped = daemon_command.replace('\\', "\\\\").replace('"', "\\\"");
    // Allow 120 s for review, up to 25 s for an in-flight write and time for lookup.
    let section = format!(
        "[mcp_servers.veon]\ncommand = \"{escaped}\"\nargs = [\"mcp\"]\ntool_timeout_sec = 180\n"
    );
    let updated = replace_or_append_toml_section(&existing, "[mcp_servers.veon]", &section);
    Ok(private_file::replace(path, &updated)?)
}

fn replace_or_append_toml_section(content: &str, header: &str, replacement: &str) -> String {
    let lines: Vec<&str> = content.lines().collect();
    let Some(start) = lines.iter().position(|l| l.trim() == header) else {
        let mut out = content.to_owned();
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(replacement);
        return out;
    };
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.trim_start().starts_with('['))
        .map_or(lines.len(), |offset| start + 1 + offset);
    let mut out = String::new();
    for line in &lines[..start] {
        out.push_str(line);
        out.push('\n');
    }
    out.push_str(replacement);
    if end < lines.len() {
        out.push('\n');
        for line in &lines[end..] {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

fn backup_file(path: &Path, raw: &str) -> Result<(), BridgeError> {
    Ok(private_file::backup_once(
        &path.with_extension("veon.bak"),
        raw,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn registers_claude_and_codex_idempotently() -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let home = dir.path();
        let before = inspect_mcp_registrations(home, "veon-daemon");
        assert!(before.iter().all(|c| !c.registered));

        register_mcp_client(home, "claude_code", "/usr/local/bin/veon-daemon")?;
        register_mcp_client(home, "codex", r"C:\Users\dev\veon-daemon.exe")?;

        let after = inspect_mcp_registrations(home, "veon-daemon");
        assert!(after.iter().all(|c| c.registered));

        // Re-registering updates cleanly without duplicating sections.
        register_mcp_client(home, "codex", "/opt/veon-daemon")?;
        let toml = fs::read_to_string(home.join(".codex").join("config.toml"))?;
        assert_eq!(toml.matches("[mcp_servers.veon]").count(), 1);
        assert_eq!(toml.matches("tool_timeout_sec = 180").count(), 1);
        assert!(toml.contains("/opt/veon-daemon"));
        Ok(())
    }

    #[test]
    fn upgrades_only_the_veon_registration_for_desktop_review() -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let path = dir.path().join("config.toml");
        let other_server = "[mcp_servers.other]\ncommand = \"other\"\ntool_timeout_sec = 30\n";
        fs::write(
            &path,
            format!(
                "[mcp_servers.veon]\ncommand = \"veon-daemon\"\nargs = [\"mcp\"]\n{other_server}"
            ),
        )?;
        register_codex_toml(&path, "/opt/veon-daemon")?;
        let upgraded = fs::read_to_string(path)?;
        assert!(upgraded.contains("tool_timeout_sec = 180"));
        assert!(upgraded.ends_with(other_server));
        Ok(())
    }
}
