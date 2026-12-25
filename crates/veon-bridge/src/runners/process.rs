use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;
use crate::scrubber::scrub_outbound_text;

#[derive(Debug, Default)]
pub struct ParsedStreamState {
    pub full_text: String,
    pub referenced_files: Vec<String>,
    pub session_id: Option<String>,
    pub error_message: Option<String>,
}

impl ParsedStreamState {
    pub fn record_file(&mut self, path: &str) {
        let trimmed = path.trim();
        if !trimmed.is_empty() && !self.referenced_files.iter().any(|f| f == trimmed) {
            self.referenced_files.push(trimmed.to_owned());
        }
    }
}

/// Resolves an executable from an explicit env override, `$PATH`, or known macOS app helper paths.
pub fn resolve_binary(
    env_override: &str,
    name: &str,
    extra_candidates: &[&str],
) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var(env_override) {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            return Some(path);
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    for candidate in extra_candidates {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }

    None
}

/// Spawns a read-only agent CLI in an isolated process group, parses NDJSON stdout lines into
/// `LocalTurnEvent`s, enforces immediate cancellation, and scrubs outbound text for secrets.
pub async fn run_streaming_cli<F>(
    binary: &Path,
    args: &[String],
    workspace_root: &Path,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
    mut on_line: F,
) -> Result<(), BridgeError>
where
    F: FnMut(&str, &mut ParsedStreamState) -> Vec<LocalTurnEvent>,
{
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .current_dir(workspace_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(unix)]
    {
        // Isolate child into its own process group so termination cleans up nested subprocesses.
        cmd.process_group(0);
    }

    let mut child = cmd.spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| BridgeError::Internal("failed to capture agent stdout".to_owned()))?;
    let mut lines = BufReader::new(stdout).lines();
    let mut state = ParsedStreamState::default();

    loop {
        tokio::select! {
            () = cancel.cancelled() => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(BridgeError::Cancelled("turn aborted by room orchestrator".to_owned()));
            }
            next = lines.next_line() => {
                match next? {
                    Some(line) => {
                        for event in on_line(&line, &mut state) {
                            let _ = events_tx.send(event).await;
                        }
                    }
                    None => break,
                }
            }
        }
    }

    let status = child.wait().await?;
    if let Some(err_msg) = state.error_message {
        return Err(BridgeError::Internal(err_msg));
    }
    if !status.success() {
        return Err(BridgeError::Internal(format!(
            "agent process exited with status {status}"
        )));
    }

    // Hard outbound secret check before allowing final reply to leave the machine.
    let report = scrub_outbound_text(&state.full_text);
    if !report.is_clean() {
        return Err(BridgeError::SecretDetected {
            count: report.findings.len(),
        });
    }

    let _ = events_tx
        .send(LocalTurnEvent::Done {
            content: state.full_text,
            referenced_files: state.referenced_files,
            session_id: state.session_id,
        })
        .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn streaming_cli_cancels_cleanly_and_blocks_leaked_secrets()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let (tx, _rx) = mpsc::channel(16);
        let cancel = CancellationToken::new();

        // Simulate a child outputting an OpenAI-style key; scrubber must block outbound Done.
        let secret_args = vec![
            "-c".to_owned(),
            "printf 'sk-proj-abcdefghijklmnopqrstuvwxyz123456\\n'".to_owned(),
        ];
        let err = run_streaming_cli(
            Path::new("/bin/sh"),
            &secret_args,
            dir.path(),
            &tx,
            &cancel,
            |line, state| {
                state.full_text.push_str(line);
                Vec::new()
            },
        )
        .await;
        assert!(matches!(err, Err(BridgeError::SecretDetected { count: 1 })));

        // Simulate human interrupt cancelling a slow command immediately.
        let sleep_args = vec!["-c".to_owned(), "sleep 10".to_owned()];
        let cancel_clone = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            cancel_clone.cancel();
        });
        let cancelled = run_streaming_cli(
            Path::new("/bin/sh"),
            &sleep_args,
            dir.path(),
            &tx,
            &cancel,
            |_, _| Vec::new(),
        )
        .await;
        assert!(matches!(cancelled, Err(BridgeError::Cancelled(_))));
        Ok(())
    }
}
