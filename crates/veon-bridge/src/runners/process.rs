use std::path::{Path, PathBuf};
use std::process::Stdio;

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
    pub thought_buffer: String,
    pub thought_emitted_len: usize,
}

impl ParsedStreamState {
    pub fn record_file(&mut self, path: &str) {
        let trimmed = path.trim();
        if !trimmed.is_empty() && !self.referenced_files.iter().any(|f| f == trimmed) {
            self.referenced_files.push(trimmed.to_owned());
        }
    }

    pub(crate) fn has_unemitted_thought(&self) -> bool {
        self.thought_buffer
            .get(self.thought_emitted_len..)
            .is_some_and(|tail| !tail.trim().is_empty())
    }
}

const MAX_THOUGHT_SUMMARY_CHARS: usize = 120;
const THOUGHT_FLUSH_MIN_BYTES: usize = 48;

/// Normalizes and scrubs a thinking/reasoning snippet into a concise one-line status update.
pub(crate) fn summarize_thought_text(raw: &str) -> Option<String> {
    let scrubbed = scrub_outbound_text(raw).redacted_text;
    let last_meaningful = scrubbed
        .lines()
        .rev()
        .map(|line| {
            line.trim()
                .trim_start_matches(['#', '-', '*', '>', ' '])
                .replace("**", "")
        })
        .find(|line| !line.trim().is_empty())?;
    let collapsed = last_meaningful
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let truncated = if collapsed.chars().count() > MAX_THOUGHT_SUMMARY_CHARS {
        let head: String = collapsed.chars().take(MAX_THOUGHT_SUMMARY_CHARS).collect();
        format!("{head}…")
    } else {
        collapsed
    };
    Some(format!("思考：{truncated}"))
}

/// Buffers streamed thought deltas and flushes on newline, sentence punctuation, or >= 48 bytes.
pub(crate) fn push_thought_delta(state: &mut ParsedStreamState, delta: &str) -> Option<String> {
    if delta.is_empty() {
        return None;
    }
    state.thought_buffer.push_str(delta);
    let should_emit = delta.contains('\n')
        || delta.trim_end().ends_with(['.', '。', '!', '?', '；', ';'])
        || state
            .thought_buffer
            .len()
            .saturating_sub(state.thought_emitted_len)
            >= THOUGHT_FLUSH_MIN_BYTES;
    if !state.has_unemitted_thought() || !should_emit {
        return None;
    }
    let status = summarize_thought_text(&state.thought_buffer)?;
    state.thought_emitted_len = state.thought_buffer.len();
    Some(status)
}

/// Flushes any unemitted buffered thought text and clears the thought buffer.
pub(crate) fn flush_thought_buffer(state: &mut ParsedStreamState) -> Option<String> {
    let status = state
        .has_unemitted_thought()
        .then(|| summarize_thought_text(&state.thought_buffer))
        .flatten();
    state.thought_buffer.clear();
    state.thought_emitted_len = 0;
    status
}

/// Scrubs outbound streamed text and status payloads before forwarding to the event channel.
pub(crate) fn scrub_turn_event(event: LocalTurnEvent) -> LocalTurnEvent {
    match event {
        LocalTurnEvent::Delta { text } => LocalTurnEvent::Delta {
            text: scrub_outbound_text(&text).redacted_text,
        },
        LocalTurnEvent::Status {
            status_text,
            active_file,
        } => LocalTurnEvent::Status {
            status_text: scrub_outbound_text(&status_text).redacted_text,
            active_file,
        },
        other => other,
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

/// Resolves a CLI binary in priority order: configured override, `env_override`, `$PATH`,
/// standard user/system bins (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), then extras.
pub fn resolve_binary_with_home(
    configured_override: Option<&Path>,
    env_override: &str,
    name: &str,
    home_dir: Option<&Path>,
    extra_candidates: &[&str],
) -> Option<PathBuf> {
    if let Some(explicit) = configured_override.filter(|p| p.is_file()) {
        return Some(explicit.to_path_buf());
    }
    if let Ok(explicit) = std::env::var(env_override) {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            return Some(path);
        }
    }
    if let Ok(path_var) = std::env::var("PATH")
        && let Some(found) = std::env::split_paths(&path_var)
            .map(|dir| dir.join(name))
            .find(|p| p.is_file())
    {
        return Some(found);
    }
    if let Some(local_bin) = home_dir
        .map(|home| home.join(".local").join("bin").join(name))
        .filter(|p| p.is_file())
    {
        return Some(local_bin);
    }
    ["/opt/homebrew/bin", "/usr/local/bin"]
        .into_iter()
        .map(|dir| Path::new(dir).join(name))
        .chain(extra_candidates.iter().map(PathBuf::from))
        .find(|p| p.is_file())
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
                            let _ = events_tx.send(scrub_turn_event(event)).await;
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
