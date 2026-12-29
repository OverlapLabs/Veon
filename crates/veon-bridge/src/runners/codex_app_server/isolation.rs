use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::BridgeError;

const MAX_LIST: u64 = 1024 * 1024;

#[derive(Deserialize)]
struct Server {
    name: String,
    enabled: bool,
}

fn unavailable() -> BridgeError {
    BridgeError::AdapterUnavailable {
        adapter: "Codex".into(),
        detail: "无法确认已关闭外部工具，本次未启动。请检查本机 Codex 配置。".into(),
    }
}

fn base(binary: &Path, workspace: &Path) -> Command {
    let mut command = Command::new(binary);
    command.current_dir(workspace).kill_on_drop(true);
    for config in [
        "features.apps=false",
        "features.plugins=false",
        "features.hooks=false",
        "web_search=\"disabled\"",
    ] {
        command.args(["-c", config]);
    }
    command
}

// The CLI merges config tables. An empty mcp_servers={} does not remove user
// or project servers. Read only the names and enabled flags, never log the CLI
// output (it can include credentials), and verify the override before attaching.
async fn list(mut command: Command) -> Result<Vec<String>, BridgeError> {
    let mut child = command
        .args(["mcp", "list", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| unavailable())?;
    let mut data = vec![];
    child
        .stdout
        .take()
        .ok_or_else(unavailable)?
        .take(MAX_LIST + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| unavailable())?;
    if data.len() as u64 > MAX_LIST || !child.wait().await.map_err(|_| unavailable())?.success() {
        return Err(unavailable());
    }
    let servers: Vec<Server> = serde_json::from_slice(&data).map_err(|_| unavailable())?;
    Ok(servers
        .into_iter()
        .filter(|s| s.enabled)
        .map(|s| s.name)
        .collect())
}

fn disabled_table(names: &[String]) -> Result<String, BridgeError> {
    let mut entries = vec![];
    for name in names {
        if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return Err(unavailable());
        }
        // A quoted TOML key keeps dots and punctuation inside the server name.
        let key = serde_json::to_string(name).map_err(|_| unavailable())?;
        entries.push(format!("{key}={{enabled=false}}"));
    }
    Ok(format!("mcp_servers={{{}}}", entries.join(",")))
}

pub(super) async fn command(
    binary: &Path,
    workspace: &Path,
    cancel: &CancellationToken,
) -> Result<Command, BridgeError> {
    let prepare = async {
        let names = list(base(binary, workspace)).await?;
        let mut command = base(binary, workspace);
        if !names.is_empty() {
            let config = disabled_table(&names)?;
            let mut check = base(binary, workspace);
            check.args(["-c", &config]);
            if !list(check).await?.is_empty() {
                return Err(unavailable());
            }
            command.args(["-c", &config]);
        }
        Ok(command)
    };
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(BridgeError::Cancelled("已停止核对".into())),
        result = tokio::time::timeout(Duration::from_secs(8), prepare) => result.map_err(|_| unavailable())?,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disable_keys_are_quoted_and_invalid_names_fail_closed() -> Result<(), BridgeError> {
        let table = disabled_table(&["veon".into(), "a.b".into()])?;
        assert_eq!(
            table,
            r#"mcp_servers={"veon"={enabled=false},"a.b"={enabled=false}}"#
        );
        assert!(disabled_table(&["a\nb".into()]).is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "requires a local Codex CLI, reads only a temporary configuration"]
    async fn local_codex_disables_both_servers_without_modifying_the_profile()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::{fs, os::unix::fs::PermissionsExt};

        let dir = tempfile::tempdir()?;
        let script = dir.path().join("isolated-codex");
        fs::write(
            &script,
            r#"#!/bin/sh
exec env -i HOME="$PWD" CODEX_HOME="$PWD" PATH=/usr/bin:/bin "$(command -v codex)" "$@"
"#,
        )?;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700))?;
        let config = dir.path().join("config.toml");
        let contents = r#"[mcp_servers.veon]
command = "/usr/bin/false"
[mcp_servers.example]
command = "/usr/bin/false"
"#;
        fs::write(&config, contents)?;
        assert_eq!(list(base(&script, dir.path())).await?.len(), 2);
        let isolated = command(&script, dir.path(), &CancellationToken::new()).await?;
        assert_eq!(list(isolated).await?, Vec::<String>::new());
        assert_eq!(fs::read_to_string(config)?, contents);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_inherited_tools_or_unreadable_config_without_echoing_cli_output()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::{fs, os::unix::fs::PermissionsExt};

        let dir = tempfile::tempdir()?;
        let script = dir.path().join("fake-codex");
        for output in [
            r#"[{"name":"veon","enabled":true,"transport":{"env":{"API_KEY":"private"}}}]"#,
            "private",
        ] {
            fs::write(&script, format!("#!/bin/sh\necho '{output}'\n"))?;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o700))?;
            let error = command(&script, dir.path(), &CancellationToken::new())
                .await
                .err()
                .ok_or("unsafe configuration accepted")?;
            assert!(!error.to_string().contains("private"));
        }
        Ok(())
    }
}
