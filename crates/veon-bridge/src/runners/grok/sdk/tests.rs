#![cfg(unix)]

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;
use std::time::Duration;

use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use super::Config;
use crate::runners::process::ParsedStreamState;
use crate::{BridgeError, LocalTurnEvent};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const AGENT: &str = "agent-01923f95-0ffc-7763-93c6-c63e19a449f8";
const KEY: &str = "synthetic-key-for-loopback-tests";
const PROMPT: &str = "Check the sample in read-only mode.";

#[test]
fn runtime_and_source_determine_the_backend_without_downgrading() -> TestResult {
    use super::super::{GrokBuildAdapter, Route, Target};
    use crate::AgentAdapter;
    use veon_protocol::SessionAttachMode::{ContinueInPlace, ForkNewSession};

    let config = || {
        Some(Config {
            binary: PathBuf::from("/mock/bridge"),
            key: KEY.into(),
        })
    };
    let terminal = "01923f95-0ffc-7763-93c6-c63e19a449f8";
    let saved = format!("sdk-{AGENT}");
    let window = format!("window-{terminal}");
    let mut status = GrokBuildAdapter::with_home(PathBuf::new()).cli_status();
    status.available = true;
    status.resolved_path = None;
    for id in [None, Some(window.as_str())] {
        GrokBuildAdapter::check_source(&status, id, ForkNewSession)?;
        assert!(matches!(
            Route::select(id, None, ForkNewSession, config())?,
            Route::Sdk(_)
        ));
        assert!(matches!(
            Route::select(id, None, ForkNewSession, None)?,
            Route::Cli(Target::New(_))
        ));
    }
    assert!(GrokBuildAdapter::check_source(&status, Some(terminal), ForkNewSession).is_err());
    assert!(matches!(
        Route::select(Some(terminal), None, ForkNewSession, config())?,
        Route::Cli(Target::Fork(_))
    ));
    assert!(matches!(
        Route::select(Some(terminal), Some(terminal), ContinueInPlace, config())?,
        Route::Cli(Target::Resume(_))
    ));
    assert!(matches!(
        Route::select(Some(&saved), Some(&saved), ContinueInPlace, config())?,
        Route::Sdk(_)
    ));
    assert!(Route::select(Some(&saved), Some(&saved), ContinueInPlace, None).is_err());
    assert!(Route::select(Some(&saved), None, ContinueInPlace, config()).is_err());
    assert!(Route::select(Some(terminal), Some(&saved), ContinueInPlace, config()).is_err());
    Ok(())
}

#[tokio::test]
async fn checks_authorization_without_opening_a_project_or_sending_a_prompt() -> TestResult {
    let fixture = Fixture::new()?;
    let case = json!({"mode":"ok","agent":AGENT,"key":KEY,"prompt":PROMPT});
    fs::write(fixture.dir.path().join("case.json"), case.to_string())?;
    super::access::verify(&fixture.config).await?;
    assert_eq!(
        fs::read_to_string(fixture.dir.path().join("methods"))?,
        "Me\nShutdown\n"
    );
    Ok(())
}
const TOOL_STATUS: &str = "Grok Build · 正在只读核对";

async fn wait_for_tool(rx: &mut mpsc::Receiver<LocalTurnEvent>) {
    assert!(matches!(rx.recv().await,
        Some(LocalTurnEvent::SessionBound { session_id }) if session_id == format!("sdk-{AGENT}")));
    assert!(matches!(rx.recv().await,
        Some(LocalTurnEvent::Status { status_text, active_file: None }) if status_text == TOOL_STATUS));
}

struct Fixture {
    dir: tempfile::TempDir,
    config: Config,
    workspace: PathBuf,
}

impl Fixture {
    fn new() -> TestResult<Self> {
        let dir = tempfile::tempdir()?;
        let binary = dir.path().join("cursor-sdk-bridge");
        fs::write(&binary, include_str!("fake_bridge.py"))?;
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700))?;
        let workspace = dir.path().join("workspace");
        fs::create_dir(&workspace)?;
        Ok(Self {
            dir,
            config: Config {
                binary,
                key: KEY.into(),
            },
            workspace,
        })
    }

    async fn invoke(
        &self,
        mode: &str,
        runtime: Option<&str>,
    ) -> TestResult<Result<ParsedStreamState, BridgeError>> {
        let root = self.dir.path();
        let case = json!({"mode": mode, "agent": AGENT, "prompt": PROMPT, "key": KEY});
        fs::write(root.join("case.json"), case.to_string())?;
        fs::write(root.join("methods"), "")?;
        let (tx, mut rx) = mpsc::channel(32);
        let cancel = CancellationToken::new();
        let result = timeout(Duration::from_secs(8), async {
            let turn = super::run(&self.config, &self.workspace, runtime, PROMPT, &tx, &cancel);
            tokio::pin!(turn);
            tokio::select! {
                outcome = &mut turn => outcome,
                () = wait_for_tool(&mut rx), if mode == "cancel" => {
                    cancel.cancel();
                    turn.await
                }
            }
        })
        .await?;

        // The bridge only logs method names after checking the bearer, JSON framing,
        // local sandbox and tool allowlist. Guard against false positives on setup errors.
        let calls = fs::read_to_string(root.join("methods"))?;
        let operations: Vec<_> = calls
            .lines()
            .filter(|m| matches!(*m, "CreateAgent" | "ResumeAgent" | "Send"))
            .collect();
        let first = if runtime.is_some() {
            "ResumeAgent"
        } else {
            "CreateAgent"
        };
        if mode == "wrong-resume" {
            assert_eq!(operations, [first], "{mode}: {result:?}");
        } else {
            assert_eq!(operations, [first, "Send"], "{mode}: {result:?}");
        }
        if mode == "ok" {
            assert!(calls.ends_with("Shutdown\n"));
        }
        if mode == "cancel" {
            assert!(cancel.is_cancelled());
            assert!(
                calls.ends_with("Send\nCancelRun\nCloseAgent\nShutdown\n"),
                "{calls}"
            );
        }
        if let Err(error) = &result {
            assert!(!error.to_string().contains("PRIVATE"), "{mode}");
            assert!(!error.to_string().contains(KEY), "{mode}");
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                LocalTurnEvent::SessionBound { session_id } => {
                    assert_ne!(mode, "wrong-resume");
                    assert_eq!(session_id, format!("sdk-{AGENT}"));
                }
                LocalTurnEvent::Status {
                    status_text,
                    active_file,
                } => {
                    assert!(!status_text.contains("PRIVATE") && !status_text.contains(KEY));
                    assert!(active_file.is_none());
                }
                _ => {
                    return Err(
                        "only verified final text can be published after SDK completion".into(),
                    );
                }
            }
        }
        Ok(result)
    }
}

#[tokio::test]
async fn creates_and_resumes_the_same_sandboxed_agent_with_only_the_final_text() -> TestResult {
    let fixture = Fixture::new()?;
    let first = fixture.invoke("ok", None).await??;
    let runtime = first.session_id.as_deref().ok_or("missing SDK session")?;
    assert_eq!(runtime, format!("sdk-{AGENT}"));
    let follow_up = fixture.invoke("ok", Some(runtime)).await??;
    for state in [first, follow_up] {
        assert_eq!(state.full_text, "checked");
        assert_eq!(state.session_id, Some(format!("sdk-{AGENT}")));
        assert_eq!(state.referenced_files, Vec::<String>::new());
        assert_eq!(state.thought_buffer, "");
    }
    Ok(())
}

#[tokio::test]
async fn a_chat_without_a_project_keeps_all_tools_off_on_resume() -> TestResult {
    let mut fixture = Fixture::new()?;
    fixture.workspace = fixture.dir.path().join(".veon/grok-discussions/chat-test");
    fs::create_dir_all(&fixture.workspace)?;
    let created = fixture.invoke("chat-only", None).await??;
    let resumed = fixture
        .invoke("chat-only", created.session_id.as_deref())
        .await??;
    assert_eq!(resumed.full_text, "checked");
    assert_eq!(created.session_id, resumed.session_id);
    Ok(())
}

#[tokio::test]
async fn refuses_a_different_agent_before_sending_the_prompt() -> TestResult {
    let runtime = format!("sdk-{AGENT}");
    let result = Fixture::new()?
        .invoke("wrong-resume", Some(&runtime))
        .await?;
    assert!(result.is_err());
    Ok(())
}

#[tokio::test]
async fn rejects_inconsistent_incomplete_and_failed_streams() -> TestResult {
    for mode in [
        "wrong-agent",
        "wrong-run",
        "no-result",
        "no-done",
        "no-end",
        "failed",
        "end-error",
        "echo-key",
    ] {
        let result = Fixture::new()?.invoke(mode, None).await?;
        assert!(result.is_err(), "accepted {mode}");
    }
    Ok(())
}

#[tokio::test]
async fn cancellation_interrupts_a_partially_received_connect_frame() -> TestResult {
    let result = Fixture::new()?.invoke("cancel", None).await?;
    assert!(matches!(result, Err(BridgeError::Cancelled(_))));
    Ok(())
}

// Exercise local persistence only. Do not call run(), Send, or the model catalog.
async fn open_and_close(fixture: &Fixture, prior: Option<&str>) -> TestResult<String> {
    let config = &fixture.config;
    let workspace = &fixture.workspace;
    let limit = Duration::from_secs(30);
    let bridge = timeout(limit, super::Bridge::start(config, workspace)).await??;
    let result = timeout(limit, async {
        let id = super::open(&bridge, config, workspace, prior, None).await?;
        bridge
            .rpc(super::AGENT, "CloseAgent", json!({"agentId": id}))
            .await?;
        Ok::<_, BridgeError>(id)
    })
    .await;
    bridge.shutdown().await;
    Ok(result??)
}

#[tokio::test]
#[ignore = "set VEON_TEST_GROK_BRIDGE to an absolute standalone SDK bridge path"]
async fn standalone_bridge_resumes_local_agent_after_restart_without_sending() -> TestResult {
    let binary = PathBuf::from(
        std::env::var_os("VEON_TEST_GROK_BRIDGE").ok_or("VEON_TEST_GROK_BRIDGE is required")?,
    );
    if !binary.is_absolute() || !binary.is_file() {
        return Err("expected an absolute path to a standalone SDK bridge executable".into());
    }
    let mut fixture = Fixture::new()?;
    let root = fixture.dir.path();
    for name in ["home", "state", "tmp"] {
        fs::create_dir(root.join(name))?;
    }
    symlink(binary, root.join("standalone"))?;
    // Keep the PID advertised by the bridge, isolate its user settings and state,
    // and pass only the synthetic key from this fixture's Config.
    fs::write(
        &fixture.config.binary,
        r#"#!/bin/sh
set -eu
root=${0%/*}
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp" \
    CURSOR_API_KEY="$CURSOR_API_KEY" "$root/standalone" "$@" --state-root "$root/state"
"#,
    )?;
    let created = open_and_close(&fixture, None).await?;
    let resumed = open_and_close(&fixture, Some(&created)).await?;
    assert_eq!(created, resumed);
    fixture.workspace = root.join(".veon/grok-discussions/chat-test");
    fs::create_dir_all(&fixture.workspace)?;
    let chat = open_and_close(&fixture, None).await?;
    assert_ne!(chat, created);
    assert_eq!(chat, open_and_close(&fixture, Some(&chat)).await?);
    Ok(())
}
