use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::adapter::{LocalTurnEvent, OutboundReviewPolicy};
use crate::error::BridgeError;
use crate::scrubber::scrub_outbound_text;

#[derive(Debug, Default)]
pub struct ParsedStreamState {
    pub full_text: String,
    pub referenced_files: Vec<String>,
    pub session_id: Option<String>,
    pub error_message: Option<String>,
    pub last_tool_error: Option<String>,
}

impl ParsedStreamState {
    pub fn record_file(&mut self, path: &str) {
        let trimmed = path.trim();
        if !trimmed.is_empty() && !self.referenced_files.iter().any(|f| f == trimmed) {
            self.referenced_files.push(trimmed.to_owned());
        }
    }
}

/// Resolves an executable from an explicit env override, `$PATH`, or extra candidate paths.
pub fn resolve_binary(
    env_override: &str,
    name: &str,
    extra_candidates: &[&str],
) -> Option<PathBuf> {
    resolve_binary_with_home(None, env_override, name, None, extra_candidates)
}

/// Resolves a CLI binary in priority order:
/// 1. User-configured override path (persisted in Veon settings)
/// 2. Explicit environment variable (`env_override`)
/// 3. `$PATH`
/// 4. Standard user/system CLI locations (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`)
///    so macOS GUI apps launched without a shell `$PATH` still find standalone CLIs
/// 5. Adapter-specific `extra_candidates`
pub fn resolve_binary_with_home(
    configured_override: Option<&Path>,
    env_override: &str,
    name: &str,
    home_dir: Option<&Path>,
    extra_candidates: &[&str],
) -> Option<PathBuf> {
    if let Some(explicit) = configured_override
        && explicit.is_file()
    {
        return Some(explicit.to_path_buf());
    }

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

    if let Some(home) = home_dir {
        let local_bin = home.join(".local").join("bin").join(name);
        if local_bin.is_file() {
            return Some(local_bin);
        }
    }

    for std_dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
        let candidate = Path::new(std_dir).join(name);
        if candidate.is_file() {
            return Some(candidate);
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

pub(crate) const DECISION_FOLLOWUP_TIMEOUT: Duration = Duration::from_secs(90);

/// Runs a one-shot local CLI command with a hard timeout and `kill_on_drop` cleanup.
/// Used for decision follow-ups whose generated answer is not part of the room stream.
pub(crate) async fn run_one_shot_cli(
    binary: &Path,
    args: &[String],
    workspace_root: &Path,
    timeout_limit: Duration,
) -> Result<(), BridgeError> {
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .current_dir(workspace_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);

    let child = cmd.spawn()?;
    let output = tokio::time::timeout(timeout_limit, child.wait_with_output())
        .await
        .map_err(|_| {
            BridgeError::Internal(format!(
                "decision follow-up CLI timed out after {}s",
                timeout_limit.as_secs()
            ))
        })??;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let detail = if stderr.is_empty() {
        format!("agent process exited with status {}", output.status)
    } else {
        format!(
            "agent process exited with status {}: {stderr}",
            output.status
        )
    };
    Err(BridgeError::Internal(detail))
}

/// Spawns a read-only agent CLI in an isolated process group using fail-closed `AutoBlock` policy.
pub async fn run_streaming_cli<F>(
    binary: &Path,
    args: &[String],
    workspace_root: &Path,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
    on_line: F,
) -> Result<(), BridgeError>
where
    F: FnMut(&str, &mut ParsedStreamState) -> Vec<LocalTurnEvent>,
{
    run_streaming_cli_with_policy(
        binary,
        args,
        workspace_root,
        events_tx,
        cancel,
        OutboundReviewPolicy::AutoBlock,
        on_line,
    )
    .await
}

/// Spawns a read-only agent CLI in an isolated process group, scrubs every streamed delta chunk
/// inline, enforces immediate cancellation, and applies `review_policy` on the final assembled reply.
pub async fn run_streaming_cli_with_policy<F>(
    binary: &Path,
    args: &[String],
    workspace_root: &Path,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
    review_policy: OutboundReviewPolicy,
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
    let stderr_task = child.stderr.take().map(spawn_stderr_collector);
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
                            let safe_event = match event {
                                LocalTurnEvent::Delta { text } => {
                                    let scrubbed = scrub_outbound_text(&text);
                                    LocalTurnEvent::Delta {
                                        text: scrubbed.redacted_text,
                                    }
                                }
                                other => other,
                            };
                            let _ = events_tx.send(safe_event).await;
                        }
                    }
                    None => break,
                }
            }
        }
    }

    let status = child.wait().await?;
    let stderr_tail = match stderr_task {
        Some(handle) => handle.await.unwrap_or_default(),
        None => String::new(),
    };
    if let Some(err_msg) = state.error_message.as_deref() {
        return Err(BridgeError::Internal(err_msg.to_owned()));
    }
    if !status.success() {
        let detail = if stderr_tail.is_empty() {
            format!("agent process exited with status {status}")
        } else {
            format!("agent process exited with status {status}: {stderr_tail}")
        };
        return Err(BridgeError::Internal(detail));
    }

    finish_stream_state(state, events_tx, review_policy).await
}

/// Completes a streamed agent turn after the transport has already established a successful
/// protocol-level completion. App-server transports intentionally terminate their child process
/// after `turn/completed`, so they cannot use the process exit-status checks above.
pub(crate) async fn finish_stream_state(
    state: ParsedStreamState,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    review_policy: OutboundReviewPolicy,
) -> Result<(), BridgeError> {
    if let Some(err_msg) = state.error_message {
        return Err(BridgeError::Internal(err_msg));
    }
    if state.full_text.trim().is_empty() {
        let detail = state.last_tool_error.map_or_else(
            || "agent exited without returning a response".to_owned(),
            |err| format!("agent exited without returning a response ({err})"),
        );
        return Err(BridgeError::Internal(detail));
    }

    // Hard outbound secret check on the complete assembled reply (catches multi-chunk secrets).
    let report = scrub_outbound_text(&state.full_text);
    if !report.is_clean() {
        return match review_policy {
            OutboundReviewPolicy::AutoBlock => Err(BridgeError::SecretDetected {
                count: report.findings.len(),
            }),
            OutboundReviewPolicy::RequestHumanApproval => {
                let _ = events_tx
                    .send(LocalTurnEvent::NeedsReview {
                        redacted_content: report.redacted_text,
                        findings: report.findings,
                        referenced_files: state.referenced_files,
                        session_id: state.session_id,
                    })
                    .await;
                Ok(())
            }
        };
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

pub(crate) fn spawn_stderr_collector(
    stderr: tokio::process::ChildStderr,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut err_lines = BufReader::new(stderr).lines();
        let mut tail = Vec::new();
        while let Ok(Some(line)) = err_lines.next_line().await {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                if tail.len() >= 12 {
                    tail.remove(0);
                }
                tail.push(trimmed.to_owned());
            }
        }
        tail.join(" | ")
    })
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

        // Empty stdout with exit 0 (e.g., soft-denied headless run) must fail rather than emit Done.
        let empty_args = vec!["-c".to_owned(), "true".to_owned()];
        let empty_err = run_streaming_cli(
            Path::new("/bin/sh"),
            &empty_args,
            dir.path(),
            &tx,
            &CancellationToken::new(),
            |_, state| {
                state.last_tool_error = Some("tool denied".to_owned());
                Vec::new()
            },
        )
        .await;
        assert!(matches!(
            empty_err,
            Err(BridgeError::Internal(ref msg)) if msg.contains("empty") || msg.contains("without returning a response")
        ));
        Ok(())
    }

    #[tokio::test]
    async fn human_approval_policy_scrubs_deltas_and_emits_needs_review()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let (tx, mut rx) = mpsc::channel(16);
        let cancel = CancellationToken::new();

        let secret_args = vec![
            "-c".to_owned(),
            "printf 'leaked sk-proj-abcdefghijklmnopqrstuvwxyz123456 here\\n'".to_owned(),
        ];
        run_streaming_cli_with_policy(
            Path::new("/bin/sh"),
            &secret_args,
            dir.path(),
            &tx,
            &cancel,
            OutboundReviewPolicy::RequestHumanApproval,
            |line, state| {
                state.full_text.push_str(line);
                vec![LocalTurnEvent::Delta {
                    text: line.to_owned(),
                }]
            },
        )
        .await?;

        let mut saw_redacted_delta = false;
        let mut saw_needs_review = false;
        while let Ok(ev) = rx.try_recv() {
            match ev {
                LocalTurnEvent::Delta { text } => {
                    assert!(!text.contains("abcdefghijklmnopqrstuvwxyz"));
                    assert!(text.contains("[REDACTED_API_KEY]"));
                    saw_redacted_delta = true;
                }
                LocalTurnEvent::NeedsReview {
                    redacted_content,
                    findings,
                    ..
                } => {
                    assert_eq!(findings.len(), 1);
                    assert!(!redacted_content.contains("abcdefghijklmnopqrstuvwxyz"));
                    saw_needs_review = true;
                }
                LocalTurnEvent::Done { .. } => {
                    panic!("flagged reply must not emit Done without approval");
                }
                LocalTurnEvent::Status { .. } | LocalTurnEvent::SessionBound { .. } => {}
            }
        }
        assert!(saw_redacted_delta);
        assert!(saw_needs_review);
        Ok(())
    }
}
