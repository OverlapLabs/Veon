use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::time::timeout;

const MAX_REPLY_BYTES: u64 = 64 * 1024;

/// Run a fresh, tool-free turn. Never pass the binding's workspace or session
/// reference. CLIs missing any required isolation flag must fail closed.
pub(super) async fn run(binary: &Path, prompt: &str, deadline: Duration) -> Option<String> {
    timeout(deadline, execute(binary, prompt))
        .await
        .ok()
        .flatten()
}

async fn execute(binary: &Path, prompt: &str) -> Option<String> {
    let working_dir = tempfile::tempdir().ok()?;
    let mut command = Command::new(binary);
    command
        .current_dir(working_dir.path())
        .env_remove("CODEX_THREAD_ID")
        .env_remove("CODEX_SESSION_ID")
        .env_remove("PWD")
        .env_remove("OLDPWD")
        .args([
            "exec",
            "--ephemeral",
            "--skip-git-repo-check",
            "--ignore-user-config",
        ])
        .args(["--sandbox", "read-only", "--web-search", "disabled"])
        .args(["--no-read-memories", "--no-subagents", "--color", "never"])
        .args([
            "-c",
            "approval_policy=\"never\"",
            "-c",
            "project_doc_max_bytes=0",
        ])
        .args([
            "-c",
            "mcp_servers={}",
            "--enable",
            "skip_host_skill_discovery",
        ]);
    for feature in [
        "shell_tool",
        "unified_exec",
        "apps",
        "plugins",
        "hooks",
        "computer_use",
        "browser_use",
        "view_image",
        "code_mode",
        "memories",
    ] {
        command.args(["--disable", feature]);
    }
    let mut child = command
        .arg("-")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut input = child.stdin.take()?;
    input.write_all(prompt.as_bytes()).await.ok()?;
    drop(input);
    let mut output = String::new();
    child
        .stdout
        .take()?
        .take(MAX_REPLY_BYTES + 1)
        .read_to_string(&mut output)
        .await
        .ok()?;
    if output.len() as u64 > MAX_REPLY_BYTES || !child.wait().await.ok()?.success() {
        return None;
    }
    Some(output)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[tokio::test]
    async fn process_deadline_and_exit_status_are_enforced() -> std::io::Result<()> {
        let directory = tempfile::tempdir()?;
        let binary = directory.path().join("fake-codex");
        fs::write(&binary, "#!/bin/sh\nexec sleep 60\n")?;
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700))?;
        let hung = run(&binary, "data", Duration::from_millis(100));
        assert_eq!(timeout(Duration::from_secs(2), hung).await?, None);
        fs::write(&binary, "#!/bin/sh\necho invalid\nexit 1\n")?;
        assert_eq!(run(&binary, "data", Duration::from_secs(2)).await, None);
        Ok(())
    }
}
