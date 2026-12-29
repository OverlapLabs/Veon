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

struct Client {
    id: &'static str,
    label: &'static str,
    file: &'static str,
}

const CLIENTS: &[Client] = &[
    Client {
        id: "claude_code",
        label: "Claude Code",
        file: ".claude.json",
    },
    Client {
        id: "codex",
        label: "Codex",
        file: ".codex/config.toml",
    },
    Client {
        id: "grok_build",
        label: "Grok Build · Agents Window",
        file: ".cursor/mcp.json",
    },
    Client {
        id: "grok_cli",
        label: "Grok Build · CLI",
        file: ".grok/config.toml",
    },
];

impl Client {
    fn status(&self, home: &Path, command: &str) -> McpClientRegistrationStatus {
        let path = home.join(self.file);
        let registered = if path.extension().is_some_and(|ext| ext == "json") {
            is_json_registered(&path)
        } else {
            is_toml_registered(&path)
        };
        McpClientRegistrationStatus {
            client: self.id.to_owned(),
            label: self.label.to_owned(),
            config_path: path,
            registered,
            daemon_command: command.to_owned(),
        }
    }
}

pub fn inspect_mcp_registrations(
    home_dir: &Path,
    daemon_command: &str,
) -> Vec<McpClientRegistrationStatus> {
    CLIENTS
        .iter()
        .map(|client| client.status(home_dir, daemon_command))
        .collect()
}

/// Only update the selected host, even when another host also reads its config.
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
    let spec = CLIENTS
        .iter()
        .find(|c| c.id == client)
        .ok_or_else(|| BridgeError::Internal(format!("unsupported MCP client: {client}")))?;
    let path = home_dir.join(spec.file);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if path.extension().is_some_and(|ext| ext == "json") {
        register_json(&path, cmd)?;
    } else {
        register_toml(&path, cmd)?;
    }
    Ok(spec.status(home_dir, cmd))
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

fn is_json_registered(path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    val.get("mcpServers").and_then(|s| s.get("veon")).is_some()
}

fn register_json(path: &Path, daemon_command: &str) -> Result<(), BridgeError> {
    let mut root: Value = if path.exists() {
        let raw = fs::read_to_string(path)?;
        backup_file(path, &raw)?;
        serde_json::from_str(&raw)
            .map_err(|e| BridgeError::Internal(format!("invalid MCP config: {e}")))?
    } else {
        json!({})
    };
    let Some(obj) = root.as_object_mut() else {
        return Err(BridgeError::Internal(
            "MCP config root must be a JSON object".to_owned(),
        ));
    };
    let servers = obj
        .entry("mcpServers".to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(map) = servers.as_object_mut() else {
        return Err(BridgeError::Internal(
            "mcpServers in MCP config must be an object".to_owned(),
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
        .map_err(|e| BridgeError::Internal(format!("serialize MCP config failed: {e}")))?;
    Ok(private_file::replace(path, &formatted)?)
}

fn is_toml_registered(path: &Path) -> bool {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| raw.parse::<toml_edit::DocumentMut>().ok())
        .is_some_and(|doc| doc.get("mcp_servers").and_then(|s| s.get("veon")).is_some())
}

fn register_toml(path: &Path, daemon_command: &str) -> Result<(), BridgeError> {
    use toml_edit::{Array, DocumentMut, Item, Table, value};

    let raw = if path.try_exists()? {
        fs::read_to_string(path)?
    } else {
        String::new()
    };
    // Do not include parser diagnostics with lines of the user's config in errors.
    let mut doc = raw
        .parse::<DocumentMut>()
        .map_err(|_| BridgeError::Internal(format!("Invalid TOML in {}", path.display())))?;
    let servers = doc.entry("mcp_servers").or_insert_with(|| {
        let mut table = Table::new();
        table.set_implicit(true);
        Item::Table(table)
    });
    let servers = servers
        .as_table_like_mut()
        .ok_or_else(|| BridgeError::Internal("mcp_servers must be a table".into()))?;
    let mut veon = Table::new();
    veon.insert("command", value(daemon_command));
    veon.insert("args", value(Array::from_iter(["mcp"])));
    // Allow time for desktop review and a pending write.
    veon.insert("tool_timeout_sec", value(180));
    servers.insert("veon", Item::Table(veon));
    if path.try_exists()? {
        backup_file(path, &raw)?;
    }
    Ok(private_file::replace(path, &doc.to_string())?)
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
    fn registers_supported_clients_idempotently() -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let home = dir.path();
        let before = inspect_mcp_registrations(home, "veon-daemon");
        assert!(before.iter().all(|c| !c.registered));

        register_mcp_client(home, "claude_code", "/usr/local/bin/veon-daemon")?;
        register_mcp_client(home, "codex", r"C:\Users\dev\veon-daemon.exe")?;

        register_mcp_client(home, "grok_build", "/opt/Veon App/daemon")?;
        register_mcp_client(home, "grok_cli", "/opt/Veon App/daemon")?;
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
    fn grok_hosts_preserve_other_servers_and_reject_invalid_configs() -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let home = dir.path();
        for (client, file, other) in [
            (
                "grok_build",
                ".cursor/mcp.json",
                r#"{"mcpServers":{"other":{"command":"external"}}}"#,
            ),
            (
                "grok_cli",
                ".grok/config.toml",
                "[mcp_servers.other]\ncommand = \"external\"\n",
            ),
        ] {
            let path = home.join(file);
            let initial = register_mcp_client(home, client, "daemon")?;
            assert_eq!(initial.config_path, path);
            fs::write(&path, other)?;
            for _ in 0..2 {
                assert!(register_mcp_client(home, client, "/opt/Veon App/daemon")?.registered);
            }
            let raw = fs::read_to_string(&path)?;
            assert!(raw.contains("external"));
            assert_eq!(raw.matches("/opt/Veon App/daemon").count(), 1);
            assert_eq!(fs::read_to_string(path.with_extension("veon.bak"))?, other);
            fs::write(&path, "[broken")?;
            assert!(register_mcp_client(home, client, "daemon").is_err());
            assert_eq!(fs::read_to_string(path)?, "[broken");
        }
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
        register_toml(&path, "/opt/veon-daemon")?;
        let upgraded = fs::read_to_string(path)?;
        assert!(upgraded.contains("tool_timeout_sec = 180"));
        assert!(upgraded.ends_with(other_server));
        Ok(())
    }
}
