use std::path::Path;

use tracing::warn;
use veon_protocol::{DecisionSyncPayload, SessionAttachMode};

use crate::adapter::{AgentAdapter, SessionDelivery, WriteBackOutcome};
use crate::error::BridgeError;
use crate::runners::antigravity::AntigravityAdapter;
use crate::runners::antigravity_api::ConversationServiceClient;
use crate::runners::process::{DECISION_FOLLOWUP_TIMEOUT, run_one_shot_cli};
use crate::session::{RefreshMechanism, SessionSurface};
use crate::writeback::{decision_followup_prompt, write_decision_file};

impl AntigravityAdapter {
    pub(super) async fn write_back_decision_with_followup(
        &self,
        workspace_root: &Path,
        payload: &DecisionSyncPayload,
    ) -> Result<WriteBackOutcome, BridgeError> {
        let local_ref = payload
            .local_session_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let runtime_ref = payload
            .runtime_session_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let discovered = self.discover_sessions().await.ok().unwrap_or_default();
        let local_is_known_cli = local_ref.is_some_and(|id| {
            discovered
                .iter()
                .any(|s| s.session_id == id && s.surface == SessionSurface::Cli)
        });
        let local_is_known_gui = local_ref.is_some_and(|id| {
            discovered
                .iter()
                .any(|s| s.session_id == id && s.surface == SessionSurface::Gui)
        });

        // A GUI conversation ID is not a valid `agy --resume` trajectory; only populate
        // `runtime_session_ref` in the markdown handoff with a resumable CLI ID.
        let mut handoff_payload = payload.clone();
        if runtime_ref.is_none() && !local_is_known_gui {
            handoff_payload.runtime_session_ref = local_ref.map(ToOwned::to_owned);
        }
        let decision_file = write_decision_file(workspace_root, &handoff_payload)?;

        // 1. If the original mounted session is an explicit CLI trajectory, resume it directly.
        if local_is_known_cli && let Some(cli_id) = local_ref {
            return self
                .resume_cli_decision_followup(
                    workspace_root,
                    &handoff_payload,
                    &decision_file,
                    cli_id,
                )
                .await;
        }

        // 2. For GUI-mounted sessions (even when prior group turns created a CLI shadow in
        //    `runtime_session_ref`), prefer delivering a live follow-up to Antigravity Desktop GUI.
        if local_ref.is_some() {
            let gui_client = if self.allow_env_ls_discovery {
                ConversationServiceClient::from_env_or_home(&self.home_dir)
            } else {
                ConversationServiceClient::from_daemon_home(&self.home_dir)
            };
            match gui_client {
                Ok(client) => {
                    match client
                        .create_decision_followup(&handoff_payload, &decision_file, None, None)
                        .await
                    {
                        Ok(created) => {
                            return Ok(WriteBackOutcome {
                                decision_file,
                                session_delivery: SessionDelivery::NewConversation,
                                refresh_applied: RefreshMechanism::SpawnGuiFollowUp {
                                    app_name: "Antigravity".to_owned(),
                                },
                                note: format!(
                                    "Decision was sent through Antigravity ConversationService as GUI follow-up {}.",
                                    created.id
                                ),
                            });
                        }
                        Err(err) => {
                            warn!(
                                error = %err,
                                "Antigravity ConversationService unreachable; falling back to CLI shadow or file handoff"
                            );
                        }
                    }
                }
                Err(BridgeError::AdapterUnavailable { .. }) => {}
                Err(err) => warn!(%err, "Antigravity GUI integration unavailable"),
            }
        }

        // 3. Fall back to resuming the CLI shadow trajectory (or an unindexed CLI local session).
        let fallback_cli_id = runtime_ref.or_else(|| {
            (!local_is_known_gui && payload.attach_mode == SessionAttachMode::ContinueInPlace)
                .then_some(local_ref)
                .flatten()
        });
        if let Some(cli_id) = fallback_cli_id {
            return self
                .resume_cli_decision_followup(
                    workspace_root,
                    &handoff_payload,
                    &decision_file,
                    cli_id,
                )
                .await;
        }

        Ok(WriteBackOutcome {
            decision_file,
            session_delivery: if local_ref.is_none() {
                SessionDelivery::NoSession
            } else {
                SessionDelivery::Manual
            },
            refresh_applied: RefreshMechanism::WorkspaceFileAndMcp,
            note: Self::passive_handoff_note(&handoff_payload),
        })
    }

    async fn resume_cli_decision_followup(
        &self,
        workspace_root: &Path,
        payload: &DecisionSyncPayload,
        decision_file: &Path,
        session_id: &str,
    ) -> Result<WriteBackOutcome, BridgeError> {
        let Some(binary) = self.resolve_agy_binary() else {
            return Ok(WriteBackOutcome::file_only(
                decision_file.to_path_buf(),
                SessionDelivery::Unconfirmed,
                "Antigravity CLI unavailable.",
            ));
        };
        let args = Self::build_read_only_args(
            Some(session_id),
            None,
            self.effort.as_deref(),
            &decision_followup_prompt(payload, decision_file),
        );
        if let Err(err) =
            run_one_shot_cli(&binary, &args, workspace_root, DECISION_FOLLOWUP_TIMEOUT).await
        {
            return Ok(WriteBackOutcome::unconfirmed(
                decision_file.to_path_buf(),
                &err,
            ));
        }
        Ok(WriteBackOutcome {
            decision_file: decision_file.to_path_buf(),
            session_delivery: SessionDelivery::resumed(payload, session_id),
            refresh_applied: RefreshMechanism::CliResumeSharedStore,
            note: format!(
                "Decision was sent to Antigravity CLI trajectory {session_id} with --resume."
            ),
        })
    }

    fn passive_handoff_note(payload: &DecisionSyncPayload) -> String {
        match payload.attach_mode {
            SessionAttachMode::ForkNewSession => match payload.runtime_session_ref.as_deref() {
                Some(id) => format!(
                    "Saved participant handoff; original Antigravity GUI was left untouched. Continue the CLI shadow with 'agy --resume {id}' or paste the handoff instruction into the original GUI."
                ),
                None => "Saved participant handoff; original Antigravity GUI was left untouched. Paste the handoff instruction into the original GUI.".to_owned(),
            },
            SessionAttachMode::ContinueInPlace => {
                "Saved participant handoff under .veon/rooms/<id>/handoffs/. The original Antigravity GUI thread was left untouched.".to_owned()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use veon_protocol::{AdapterKind, DecisionId, ParticipantId, RoomId};

    use super::*;

    fn sample_payload() -> DecisionSyncPayload {
        DecisionSyncPayload {
            decision_id: DecisionId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("gui-origin".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Keep the cursor contract.".to_owned(),
            source_message_ids: Vec::new(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: Vec::new(),
            runtime_session_ref: Some("agy-shadow-42".to_owned()),
            adapter_kind: Some(AdapterKind::Antigravity),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn decision_sync_prefers_gui_conversation_service_even_when_cli_shadow_exists()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();

        let daemon_dir = dir
            .path()
            .join(".gemini")
            .join("antigravity")
            .join("daemon");
        std::fs::create_dir_all(&daemon_dir)?;
        std::fs::write(
            daemon_dir.join(format!("hub_{port}.json")),
            format!(r#"{{"httpPort":{port},"csrfToken":"csrf-live"}}"#),
        )?;

        let server = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buf = vec![0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let body = r#"{"conversation":{"id":"gui-followup-77"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });

        let adapter = AntigravityAdapter::with_home(dir.path().to_path_buf());
        let outcome = adapter
            .write_back_decision(dir.path(), &sample_payload())
            .await?;
        server.await?;

        assert_eq!(
            outcome.refresh_applied,
            RefreshMechanism::SpawnGuiFollowUp {
                app_name: "Antigravity".to_owned()
            }
        );
        assert!(outcome.note.contains("gui-followup-77"));
        assert_eq!(outcome.session_delivery.receipt(), "veon:new");
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn decision_sync_resumes_saved_cli_shadow_without_gui_service()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let script = dir.path().join("mock-agy.sh");
        std::fs::write(
            &script,
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > agy-followup-args.log\n",
        )?;
        let mut permissions = std::fs::metadata(&script)?.permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script, permissions)?;

        let adapter = AntigravityAdapter::with_home(dir.path().to_path_buf());
        adapter.set_binary_override(Some(script));

        let outcome = adapter
            .write_back_decision(dir.path(), &sample_payload())
            .await?;
        assert_eq!(
            outcome.refresh_applied,
            RefreshMechanism::CliResumeSharedStore
        );
        let args = std::fs::read_to_string(dir.path().join("agy-followup-args.log"))?;
        assert_eq!(outcome.session_delivery.receipt(), "veon:runtime");
        assert!(args.contains("agy-shadow-42"));
        assert!(args.contains("Keep the cursor contract."));
        Ok(())
    }
}
