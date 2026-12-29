mod mount_context;
use mount_context::build_mount_context;
use std::path::PathBuf;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio_util::sync::CancellationToken;
use tracing::warn;
use veon_bridge::{
    AdapterCliStatus, BridgeClient, BridgeConnectionConfig, BridgeConnectionStatus,
    ContextPacketDraft, DiscoveredSession, L0ExtractionMode, LocalParticipantBinding,
    scrub_publish_context_request,
};
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, ClientCapability, ContextPacket, ParticipantId,
    ParticipantStatus, ParticipantSummary, RoomId, SessionAttachMode, UpsertParticipantRequest,
};

use crate::http_proxy::{delete_json, post_json};
use crate::state::{
    ActiveWorkspace, ConnectionInfo, DesktopState, derive_ws_url, normalize_http_url,
};

#[derive(Debug, Deserialize)]
pub struct MountSessionArgs {
    pub room_id: RoomId,
    pub display_name: String,
    pub adapter_kind: AdapterKind,
    pub capability_mode: Option<AdapterCapabilityMode>,
    pub attach_mode: Option<SessionAttachMode>,
    pub local_session_ref: Option<String>,
    pub workspace_root: String,
    pub role_tag: Option<String>,
    pub summary: String,
    pub goal: String,
    #[serde(default)]
    pub findings: Vec<String>,
    #[serde(default)]
    pub contracts: Vec<String>,
    #[serde(default)]
    pub rejected_options: Vec<String>,
    #[serde(default)]
    pub open_questions: Vec<String>,
    #[serde(default)]
    pub assumptions: Vec<String>,
    #[serde(default)]
    pub files: Vec<String>,
    pub branch_name: Option<String>,
    #[serde(default)]
    pub repo_identifier: Option<String>,
    #[serde(default)]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub dirty_files: Vec<String>,
    #[serde(default)]
    pub excluded_files: Vec<String>,
    #[serde(default)]
    pub dirty_files_reviewed: bool,
    #[serde(default)]
    pub source_session_updated_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default)]
    pub test_status: Option<String>,
    #[serde(default)]
    pub build_status: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct MountSessionResult {
    pub participant: ParticipantSummary,
    pub context: ContextPacket,
}

#[tauri::command]
pub async fn connect_workspace(
    app: AppHandle,
    state: State<'_, DesktopState>,
    server_url: String,
    token: String,
) -> Result<ConnectionInfo, String> {
    let http_url = normalize_http_url(&server_url)?;
    let ws_url = derive_ws_url(&http_url)?;
    let trimmed_token = token.trim().to_owned();
    if trimmed_token.is_empty() {
        return Err("token cannot be empty".to_owned());
    }

    let mut cfg = BridgeConnectionConfig::new(ws_url, trimmed_token.clone());
    cfg.capabilities = vec![ClientCapability::Client, ClientCapability::Bridge];
    let client = BridgeClient::new(cfg, state.local_state.clone());
    if let Err(err) = client.restore_bindings_from_registry(&state.registry).await {
        warn!(error = %err, "failed to restore persisted local agent bindings");
    }
    let shutdown = CancellationToken::new();

    let mut event_rx = client.subscribe_events();
    let app_for_ws = app.clone();
    let ws_forwarder = tauri::async_runtime::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(envelope) => {
                    if let Err(err) = app_for_ws.emit("veon://ws", &envelope) {
                        warn!(error = %err, "failed to emit veon://ws event");
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!(skipped, "desktop UI lagged behind ws broadcast");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut status_rx = client.subscribe_status();
    let app_for_status = app.clone();
    let status_forwarder = tauri::async_runtime::spawn(async move {
        loop {
            let current = status_rx.borrow().clone();
            let _ = app_for_status.emit("veon://status", &current);
            if status_rx.changed().await.is_err() {
                break;
            }
        }
    });

    let client_runner = client.clone();
    let shutdown_runner = shutdown.clone();
    let runner_task = tauri::async_runtime::spawn(async move {
        client_runner
            .run_with_reconnect(Vec::new(), shutdown_runner)
            .await;
    });

    let mut wait_status = client.subscribe_status();
    let active = ActiveWorkspace {
        server_http_url: http_url,
        token: trimmed_token,
        client,
        shutdown,
        tasks: vec![ws_forwarder, status_forwarder, runner_task],
    };

    {
        let mut guard = state.session.write().await;
        if let Some(previous) = guard.replace(active) {
            previous.shutdown();
        }
    }

    let _ = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let current = wait_status.borrow().clone();
            match current {
                BridgeConnectionStatus::Connected { .. }
                | BridgeConnectionStatus::Reconnecting { .. } => break,
                BridgeConnectionStatus::Disconnected | BridgeConnectionStatus::Connecting => {
                    if wait_status.changed().await.is_err() {
                        break;
                    }
                }
            }
        }
    })
    .await;

    state.connection_info().await
}

#[tauri::command]
pub async fn disconnect_workspace(state: State<'_, DesktopState>) -> Result<(), String> {
    let previous = state.session.write().await.take();
    if let Some(active) = previous {
        active.shutdown();
    }
    Ok(())
}

#[tauri::command]
pub async fn get_connection_info(state: State<'_, DesktopState>) -> Result<ConnectionInfo, String> {
    state.connection_info().await
}

#[tauri::command]
pub async fn discover_local_sessions(
    state: State<'_, DesktopState>,
    limit: Option<usize>,
) -> Result<Vec<DiscoveredSession>, String> {
    Ok(state
        .registry
        .discover_all(limit.unwrap_or(usize::MAX))
        .await)
}

#[tauri::command]
pub async fn get_adapter_cli_statuses(
    state: State<'_, DesktopState>,
) -> Result<Vec<AdapterCliStatus>, String> {
    Ok(state.registry.cli_statuses())
}

#[tauri::command]
pub async fn set_adapter_cli_path(
    state: State<'_, DesktopState>,
    adapter_kind: AdapterKind,
    binary_path: Option<String>,
) -> Result<AdapterCliStatus, String> {
    state
        .registry
        .configure_cli_path(&state.local_state, adapter_kind, binary_path.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn extract_l0_draft(
    state: State<'_, DesktopState>,
    adapter_kind: AdapterKind,
    session_id: String,
    mode: Option<L0ExtractionMode>,
    force_refresh: Option<bool>,
) -> Result<ContextPacketDraft, String> {
    state
        .registry
        .extract_l0_with_mode(
            adapter_kind,
            &session_id,
            mode.unwrap_or(L0ExtractionMode::Quick),
            Some(&state.local_state),
            force_refresh.unwrap_or(false),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mount_local_session(
    state: State<'_, DesktopState>,
    args: MountSessionArgs,
) -> Result<MountSessionResult, String> {
    let client = state.active_client().await?;
    let device_id = state
        .local_state
        .get_or_create_device_id()
        .map_err(|e| e.to_string())?;
    let adapter = state.registry.get(args.adapter_kind).ok_or_else(|| {
        format!(
            "adapter {:?} is not registered on this device",
            args.adapter_kind
        )
    })?;
    let capability_mode = args.capability_mode.unwrap_or(adapter.capability_mode());
    if capability_mode == AdapterCapabilityMode::Active {
        let cli = adapter.cli_status();
        if args.adapter_kind == AdapterKind::GrokBuild {
            veon_bridge::GrokBuildAdapter::check_source(
                &cli,
                args.local_session_ref.as_deref(),
                args.attach_mode
                    .unwrap_or(SessionAttachMode::ForkNewSession),
            )
            .map_err(|err| err.to_string())?;
        } else if !cli.available {
            return Err(match cli.install_hint {
                Some(hint) => format!(
                    "未检测到 {} CLI，请先在设置中配置路径或安装（{}）后再接入",
                    cli.cli_name, hint
                ),
                None => format!(
                    "未检测到 {} CLI，请先配置可执行文件路径后再接入",
                    cli.cli_name
                ),
            });
        }
    }

    let workspace_path = if args.adapter_kind == AdapterKind::GrokBuild {
        veon_bridge::GrokBuildAdapter::mount_workspace(
            &args.workspace_root,
            args.local_session_ref.as_deref(),
        )
        .map_err(|e| e.to_string())?
    } else {
        PathBuf::from(&args.workspace_root)
    };
    let upsert_req = UpsertParticipantRequest {
        participant_id: None,
        display_name: Some(args.display_name.clone()),
        device_id: Some(device_id),
        adapter_kind: Some(args.adapter_kind),
        capability_mode: Some(capability_mode),
        attach_mode: Some(
            args.attach_mode
                .unwrap_or(SessionAttachMode::ForkNewSession),
        ),
        local_session_ref: args.local_session_ref.clone(),
        role_tag: args.role_tag.clone(),
        model: None,
        reasoning_effort: None,
        status: Some(ParticipantStatus::Live),
    };
    let participant: ParticipantSummary = post_json(
        &state,
        &format!("/api/v1/rooms/{}/participants", args.room_id),
        &upsert_req,
    )
    .await?;

    let mut ctx_req = build_mount_context(participant.id, &workspace_path, args);
    let _ = scrub_publish_context_request(&mut ctx_req, Some(&workspace_path));
    let context: ContextPacket = post_json(
        &state,
        &format!("/api/v1/rooms/{}/context", participant.room_id),
        &ctx_req,
    )
    .await?;

    client
        .register_binding(LocalParticipantBinding {
            room_id: participant.room_id,
            participant_id: participant.id,
            workspace_root: workspace_path,
            adapter,
        })
        .await;

    Ok(MountSessionResult {
        participant,
        context,
    })
}

#[tauri::command]
pub async fn unmount_local_session(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<ParticipantSummary, String> {
    let detached: ParticipantSummary = delete_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/participants/{participant_id}"),
    )
    .await?;
    if let Ok(client) = state.active_client().await {
        client.unregister_binding(room_id, participant_id).await;
    }
    Ok(detached)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_mount_context_strips_excluded_files_from_both_files_and_dirty_files() {
        let dir = std::env::temp_dir();
        let req = build_mount_context(
            ParticipantId::new(),
            &dir,
            MountSessionArgs {
                room_id: RoomId::new(),
                display_name: "Codex".to_owned(),
                adapter_kind: AdapterKind::Codex,
                capability_mode: None,
                attach_mode: None,
                local_session_ref: Some("sess-1".to_owned()),
                workspace_root: dir.display().to_string(),
                role_tag: None,
                summary: "Summary".to_owned(),
                goal: "Goal".to_owned(),
                findings: vec![],
                contracts: vec![],
                rejected_options: vec![],
                open_questions: vec![],
                assumptions: vec![],
                files: vec!["src/public.rs".to_owned(), "src/private.rs".to_owned()],
                branch_name: Some("main".to_owned()),
                repo_identifier: Some("veon".to_owned()),
                head_commit: Some("abc1234".to_owned()),
                dirty_files: vec!["./src/private.rs".to_owned(), "src/public.rs".to_owned()],
                excluded_files: vec!["src/private.rs".to_owned()],
                dirty_files_reviewed: true,
                source_session_updated_at: None,
                test_status: None,
                build_status: None,
            },
        );
        assert_eq!(req.files, vec!["src/public.rs"]);
        assert_eq!(req.dirty_files, vec!["src/public.rs"]);
    }
}
