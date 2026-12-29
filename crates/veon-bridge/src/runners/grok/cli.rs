use std::path::Path;
use std::process::Stdio;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use uuid::Uuid;
use veon_protocol::SessionAttachMode;

use crate::discovery::grok::{WINDOW_PREFIX, session_uuid};
use crate::runners::process::{ParsedStreamState, spawn_stderr_collector};
use crate::{BridgeError, LocalTurnEvent};

#[derive(Debug, Clone, Copy)]
pub(super) enum Target {
    New(Uuid),
    Fork(Uuid),
    Resume(Uuid),
}

impl Target {
    pub(super) fn select(id: Option<&str>, mode: SessionAttachMode) -> Result<Self, BridgeError> {
        let Some(raw) = id else {
            return Ok(Self::New(Uuid::now_v7()));
        };
        if mode == SessionAttachMode::ForkNewSession
            && raw
                .strip_prefix(WINDOW_PREFIX)
                .and_then(session_uuid)
                .is_some()
        {
            return Ok(Self::New(Uuid::now_v7()));
        }
        let id = session_uuid(raw).ok_or_else(mismatch)?;
        Ok(match mode {
            SessionAttachMode::ContinueInPlace => Self::Resume(id),
            SessionAttachMode::ForkNewSession => Self::Fork(id),
        })
    }

    fn accepts(self, id: Uuid) -> bool {
        match self {
            Self::New(expected) | Self::Resume(expected) => id == expected,
            Self::Fork(parent) => id != parent,
        }
    }

    fn command(self, bin: &Path, workspace: &Path, read_files: bool) -> Command {
        let mut command = Command::new(bin);
        match self {
            Self::New(id) => command.args(["--session-id", &id.to_string()]),
            // The unified daemon chooses the child ID. It rejects --session-id on forks.
            Self::Fork(id) => command.args(["--resume", &id.to_string(), "--fork-session"]),
            Self::Resume(id) => command.args(["--resume", &id.to_string()]),
        };
        command.args([
            "--sandbox",
            "read-only",
            "--permission-mode",
            "dontAsk",
            "--tools",
            "read_file,grep,list_dir",
            "--disallowed-tools",
            "search_tool,use_tool,run_terminal_cmd,task,write,search_replace",
            "--deny",
            "MCPTool",
            "--deny",
            "Bash",
            "--deny",
            "Edit",
            "--deny",
            "Write",
            "--no-memory",
            "--no-subagents",
            "--disable-web-search",
            "--output-format",
            "stream-json",
        ]);
        if !read_files {
            command.args([
                "--disallowed-tools",
                "read_file,grep,list_dir",
                "--deny",
                "Read",
                "--deny",
                "Grep",
            ]);
        }
        for key in [
            "GROK_WORKFLOWS",
            "GROK_CURSOR_MCPS_ENABLED",
            "GROK_CLAUDE_MCPS_ENABLED",
            "GROK_CURSOR_HOOKS_ENABLED",
            "GROK_CLAUDE_HOOKS_ENABLED",
        ] {
            command.env(key, "0");
        }
        command
            .args(["-p", "-"])
            .current_dir(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        command
    }

    pub(super) async fn run(
        self,
        bin: &Path,
        workspace: &Path,
        prompt: &str,
        read_files: bool,
        events: Option<&mpsc::Sender<LocalTurnEvent>>,
    ) -> Result<ParsedStreamState, BridgeError> {
        let mut child = self.command(bin, workspace, read_files).spawn()?;
        let mut stdin = child.stdin.take().ok_or_else(failed)?;
        let stdout = child.stdout.take().ok_or_else(failed)?;
        let errors = spawn_stderr_collector(child.stderr.take().ok_or_else(failed)?);
        let mut lines = BufReader::new(stdout).lines();
        let mut stream = Stream::default();
        let send = async move {
            let result = stdin.write_all(prompt.as_bytes()).await;
            drop(stdin);
            Ok::<_, BridgeError>(result)
        };
        let read = async {
            while let Some(line) = lines.next_line().await? {
                let Some(event) = stream.next(self, &line)? else {
                    continue;
                };
                if let Some(tx) = events {
                    let _ = tx.send(event).await;
                }
            }
            Ok::<(), BridgeError>(())
        };
        let (written, ()) = tokio::try_join!(send, read)?;
        let status = child.wait().await?;
        let stderr = errors.await.unwrap_or_default();
        if !status.success() {
            return Err(cli_error(&stderr));
        }
        written?;
        stream.finish()
    }
}

#[derive(Default)]
struct Stream {
    session: Option<Uuid>,
    last_answer: Option<String>,
    result: Option<String>,
}

impl Stream {
    fn next(&mut self, target: Target, line: &str) -> Result<Option<LocalTurnEvent>, BridgeError> {
        if line.trim().is_empty() {
            return Ok(None);
        }
        let event: Value = serde_json::from_str(line).map_err(|_| failed())?;
        if event["type"] == "error" {
            return Err(cli_error(event["message"].as_str().unwrap_or_default()));
        }
        let id = event["session_id"]
            .as_str()
            .and_then(session_uuid)
            .ok_or_else(mismatch)?;
        if !target.accepts(id)
            || self.session.is_some_and(|prior| prior != id)
            || self.result.is_some()
        {
            return Err(mismatch());
        }
        match event["type"].as_str() {
            Some("system") if event["subtype"] == "init" && self.session.is_none() => {
                self.session = Some(id);
                Ok(Some(LocalTurnEvent::SessionBound {
                    session_id: id.to_string(),
                }))
            }
            _ if self.session.is_none() => Err(mismatch()),
            Some("assistant")
                if event["model_call_id"].is_null() && event["timestamp_ms"].is_null() =>
            {
                // Hold until the success receipt. Never publish thoughts, tool output or partial secrets.
                let parts = event["message"]["content"].as_array().ok_or_else(failed)?;
                self.last_answer = Some(
                    parts
                        .iter()
                        .filter(|p| p["type"] == "text")
                        .filter_map(|p| p["text"].as_str())
                        .collect(),
                );
                Ok(None)
            }
            Some("tool_call") if event["subtype"] == "started" => {
                Ok(Some(LocalTurnEvent::Status {
                    status_text: "Grok Build · 正在只读核对".into(),
                    active_file: None,
                }))
            }
            Some("result") => {
                if event["subtype"] != "success" || event["is_error"] != false {
                    return Err(failed());
                }
                self.result = Some(event["result"].as_str().ok_or_else(failed)?.to_owned());
                Ok(None)
            }
            _ => Ok(None),
        }
    }
    fn finish(self) -> Result<ParsedStreamState, BridgeError> {
        let result = self.result.ok_or_else(failed)?;
        Ok(ParsedStreamState {
            full_text: self.last_answer.unwrap_or(result),
            session_id: Some(self.session.ok_or_else(mismatch)?.to_string()),
            ..Default::default()
        })
    }
}

fn mismatch() -> BridgeError {
    BridgeError::SessionNotFound("Grok Build 会话标识不匹配，请重新选择会话".into())
}
fn failed() -> BridgeError {
    BridgeError::Internal("Grok Build 未完成只读请求，请检查 grok CLI 版本及登录状态".into())
}
fn cli_error(message: &str) -> BridgeError {
    if message.contains("Not signed in") || message.contains("grok login") {
        return BridgeError::AdapterUnavailable {
            adapter: "Grok Build".into(),
            detail: "请先在终端运行 grok login 登录后重试".into(),
        };
    }
    failed()
}
