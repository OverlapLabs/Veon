use std::path::Path;

use super::*;
use crate::{DiscoveredSession, SessionSurface, WriteBackOutcome};
use veon_protocol::{AdapterKind, DecisionSyncPayload};

struct Local {
    count: usize,
    wait: bool,
}

#[async_trait::async_trait]
impl AgentAdapter for Local {
    fn kind(&self) -> AdapterKind {
        AdapterKind::Codex
    }
    fn capability_mode(&self) -> AdapterCapabilityMode {
        AdapterCapabilityMode::Active
    }

    async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
        Ok(vec![
            DiscoveredSession {
                session_id: "chosen".into(),
                adapter_kind: self.kind(),
                capability_mode: self.capability_mode(),
                title: "private title".into(),
                preview: "private history".into(),
                surface: SessionSurface::Cli,
                workspace_path: Some(std::env::temp_dir()),
                name: None,
                git_branch: None,
                model: None,
                updated_at: chrono::Utc::now(),
                active_writer_detected: true,
                recommended_attach_mode: SessionAttachMode::ContinueInPlace,
                supported_attach_modes: vec![SessionAttachMode::ForkNewSession],
                refresh_mechanisms: vec![],
            };
            self.count
        ])
    }

    async fn run_private_check(
        &self,
        check: &PrivateCheck,
        events: mpsc::Sender<LocalTurnEvent>,
        cancel: CancellationToken,
    ) -> Result<(), BridgeError> {
        assert_eq!(check.request.attach_mode, SessionAttachMode::ForkNewSession);
        assert!(check.request.read_only && check.request.runtime_session_ref.is_none());
        assert_eq!(check.request.local_session_ref.as_deref(), Some("chosen"));
        assert!(check.prompt.contains("cursor?"));
        assert!(
            !check.prompt.contains("private history") && !check.prompt.contains("private title")
        );
        for _ in 0..80 {
            let _ = events
                .send(LocalTurnEvent::Delta {
                    text: "private stream".into(),
                })
                .await;
        }
        if self.wait {
            cancel.cancelled().await;
        }
        let _ = events
            .send(LocalTurnEvent::Done {
                content: "answer sk-abcdefghijklmnopqrstuvwxyz".into(),
                referenced_files: vec!["private path".into()],
                session_id: Some("private session".into()),
            })
            .await;
        Ok(())
    }

    async fn run_read_only_turn(
        &self,
        _: &TurnStartPayload,
        _: &Path,
        _: mpsc::Sender<LocalTurnEvent>,
        _: CancellationToken,
    ) -> Result<(), BridgeError> {
        unreachable!()
    }

    async fn write_back_decision(
        &self,
        _: &Path,
        _: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError> {
        unreachable!()
    }
}

#[tokio::test]
async fn only_returns_the_final_redacted_text() -> Result<(), BridgeError> {
    let adapter = Local {
        count: 1,
        wait: false,
    };
    let draft = draft_reply(&adapter, "chosen", "cursor?", CancellationToken::new()).await?;
    assert_eq!(draft, "answer [REDACTED_API_KEY]");
    Ok(())
}

#[tokio::test]
async fn missing_or_ambiguous_sessions_do_not_start_a_turn() {
    for count in [0, 2] {
        let adapter = Local { count, wait: false };
        let result = draft_reply(&adapter, "chosen", "cursor?", CancellationToken::new()).await;
        assert!(matches!(result, Err(BridgeError::SessionNotFound(_))));
    }
}

#[tokio::test]
async fn cancellation_discards_even_a_late_final_event() {
    let adapter = Local {
        count: 1,
        wait: true,
    };
    let cancel = CancellationToken::new();
    let task = draft_reply(&adapter, "chosen", "cursor?", cancel.clone());
    let (result, ()) = tokio::join!(task, async {
        tokio::task::yield_now().await;
        cancel.cancel();
    });
    assert!(matches!(result, Err(BridgeError::Cancelled(_))));
}
