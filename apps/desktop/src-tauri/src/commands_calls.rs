use std::collections::HashMap;
use std::path::PathBuf;

use serde_json::json;
use tauri::State;
use veon_bridge::{
    DiscoveryConfig, IpcStageCallResponse, LocalParticipantBinding, McpClientRegistrationStatus,
    SessionMatchInput, SessionMatchResult, discover_all_sessions, inspect_mcp_registrations,
    match_sessions_for_call, register_mcp_client, resolve_veon_daemon_command,
    scrub_publish_context_request,
};
use veon_protocol::{
    AdapterCapabilityMode, AnswerCallRequest, CallOpeningBrief, CallOutcomeResponse,
    CreateCallRequest, CreateCallResponse, DeclineCallRequest, DirectoryPeopleResponse,
    ParticipantKind, RoomInvitation, RoomInvitationId, RoomSnapshotPayload, UserId,
};

use crate::http_proxy::{get_json, post_json};
use crate::state::DesktopState;

#[tauri::command]
pub async fn list_people(
    state: State<'_, DesktopState>,
    query: Option<String>,
) -> Result<DirectoryPeopleResponse, String> {
    let account = state.account_key().await?;
    let aliases = state
        .local_state
        .list_contact_aliases(&account)
        .map_err(|e| e.to_string())?;
    let path =
        veon_bridge::local_ipc::directory_path(query.as_deref().unwrap_or_default(), &aliases)
            .map_err(|e| e.to_string())?;
    get_json(&state, &path).await
}

#[tauri::command]
pub async fn create_call(
    state: State<'_, DesktopState>,
    mut request: CreateCallRequest,
    workspace_root: Option<String>,
    stage_id: Option<String>,
) -> Result<CreateCallResponse, String> {
    let base = state.account_key().await?;
    let device_id = state
        .local_state
        .get_or_create_device_id()
        .map_err(|e| e.to_string())?;
    let ws_path = workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let brief = &request.opening_brief;
    if [&request.title, &brief.question]
        .into_iter()
        .chain(&brief.evidence)
        .chain(&brief.ask)
        .any(|text| !veon_bridge::scrub_outbound_text(text).is_clean())
    {
        return Err("开场内容包含敏感信息，请脱敏后再发".into());
    }
    if let Some(ref mut agent) = request.sender_agent {
        agent.device_id = Some(device_id);
        if agent.capability_mode.is_none() {
            agent.capability_mode = Some(AdapterCapabilityMode::Active);
        }
    }
    if let Some(ref mut ctx) = request.sender_context {
        let _ = scrub_publish_context_request(ctx, ws_path.as_deref());
    }

    let created = crate::http_proxy::post_dispatch(&state, &request, stage_id.as_deref()).await?;
    if state.account_key().await.as_deref() != Ok(base.as_str()) {
        return Err("账号已变化，请在原账号中查看邀请结果".into());
    }
    if let (Some(ws), Some(agent_req)) = (ws_path, request.sender_agent.as_ref())
        && let Some(adapter_kind) = agent_req.adapter_kind
        && let Some(agent_summary) =
            created.room.participants.iter().rev().find(|p| {
                p.kind == ParticipantKind::Agent && p.owner_user_id == created.call.sender_id
            })
    {
        if let Some(adapter) = state.registry.get(adapter_kind)
            && let Ok(client) = state.active_client().await
        {
            client
                .register_binding(LocalParticipantBinding {
                    room_id: created.room.room.id,
                    participant_id: agent_summary.id,
                    workspace_root: ws.clone(),
                    adapter,
                })
                .await;
            let _ = client.subscribe_room(created.room.room.id, None).await;
        }
        for invite in &created.invitations {
            let _ = state.local_state.record_collab_session(
                &base,
                invite.recipient_id,
                &ws,
                adapter_kind,
            );
        }
    }
    Ok(created)
}

#[tauri::command]
pub async fn answer_call(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
    mut request: AnswerCallRequest,
    workspace_root: Option<String>,
    sender_id: Option<UserId>,
) -> Result<RoomSnapshotPayload, String> {
    let base = state.account_key().await?;
    let device_id = state
        .local_state
        .get_or_create_device_id()
        .map_err(|e| e.to_string())?;
    let ws_path = workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let wants_opening_reply = request.auto_opening_reply;

    if let Some(ref mut agent) = request.attach_agent {
        agent.device_id = Some(device_id);
        if agent.capability_mode.is_none() {
            agent.capability_mode = Some(AdapterCapabilityMode::Active);
        }
        // Defer opening turn until local BridgeClient binding and room subscription are registered.
        request.auto_opening_reply = false;
    }
    if let Some(ref mut ctx) = request.initial_context {
        let _ = scrub_publish_context_request(ctx, ws_path.as_deref());
    }

    let snapshot: RoomSnapshotPayload = post_json(
        &state,
        &format!("/api/v1/invitations/{id}/answer"),
        &request,
    )
    .await?;

    if let (Some(ws), Some(agent_req)) = (ws_path, request.attach_agent.as_ref())
        && let Some(adapter_kind) = agent_req.adapter_kind
        && let Some(agent_summary) = snapshot.participants.iter().rev().find(|p| {
            p.kind == ParticipantKind::Agent
                && p.device_id == Some(device_id)
                && p.adapter_kind == Some(adapter_kind)
        })
    {
        if let Some(adapter) = state.registry.get(adapter_kind)
            && let Ok(client) = state.active_client().await
        {
            client
                .register_binding(LocalParticipantBinding {
                    room_id: snapshot.room.id,
                    participant_id: agent_summary.id,
                    workspace_root: ws.clone(),
                    adapter,
                })
                .await;
            let _ = client.subscribe_room(snapshot.room.id, None).await;
        }
        if let Some(peer) = sender_id {
            let _ = state
                .local_state
                .record_collab_session(&base, peer, &ws, adapter_kind);
        }
        if wants_opening_reply {
            let _: serde_json::Value = post_json(
                &state,
                &format!("/api/v1/rooms/{}/opening-reply", snapshot.room.id),
                &json!({ "participant_id": agent_summary.id }),
            )
            .await
            .unwrap_or(serde_json::Value::Null);
            return get_json(&state, &format!("/api/v1/rooms/{}", snapshot.room.id)).await;
        }
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn decline_call(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
    request: DeclineCallRequest,
) -> Result<RoomInvitation, String> {
    post_json(
        &state,
        &format!("/api/v1/invitations/{id}/decline"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn get_call_outcome(
    state: State<'_, DesktopState>,
    call_id: Option<RoomInvitationId>,
) -> Result<CallOutcomeResponse, String> {
    let path = match call_id {
        Some(id) => format!("/api/v1/calls/{id}/outcome"),
        None => "/api/v1/calls/latest/outcome".to_owned(),
    };
    get_json(&state, &path).await
}

#[tauri::command]
pub async fn match_call_sessions(
    state: State<'_, DesktopState>,
    room_title: String,
    opening_brief: Option<CallOpeningBrief>,
    sender_id: Option<UserId>,
) -> Result<SessionMatchResult, String> {
    let config = DiscoveryConfig::from_system().map_err(|e| e.to_string())?;
    let sessions = discover_all_sessions(&config)
        .await
        .map_err(|e| e.to_string())?;
    let (peer_workspaces, preferred_adapter) = if let Ok(base) = state.account_key().await {
        let ws = sender_id
            .and_then(|peer| state.local_state.list_peer_workspaces(&base, peer).ok())
            .unwrap_or_default();
        let pref = state.local_state.preferred_adapter(&base).ok().flatten();
        (ws, pref)
    } else {
        (Vec::new(), None)
    };
    let input = SessionMatchInput {
        room_title,
        brief: opening_brief,
        peer_workspaces,
        preferred_adapter,
        cached_goals: HashMap::new(),
        now: None,
    };
    Ok(match_sessions_for_call(&sessions, &input))
}

#[tauri::command]
pub async fn list_contact_aliases(
    state: State<'_, DesktopState>,
) -> Result<HashMap<UserId, Vec<String>>, String> {
    let base = state.account_key().await?;
    state
        .local_state
        .list_contact_aliases(&base)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_contact_aliases(
    state: State<'_, DesktopState>,
    user_id: UserId,
    aliases: Vec<String>,
) -> Result<(), String> {
    let base = state.account_key().await?;
    state
        .local_state
        .save_contact_aliases(&base, user_id, &aliases)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn resolve_staged_call(
    state: State<'_, DesktopState>,
    stage_id: String,
    response: IpcStageCallResponse,
) -> Result<(), String> {
    if let Some(approval) = state.pending_staged_calls.lock().await.remove(&stage_id) {
        approval.finish(response);
    }
    Ok(())
}

#[tauri::command]
pub fn get_mcp_registration_statuses() -> Result<Vec<McpClientRegistrationStatus>, String> {
    let home = dirs::home_dir().ok_or_else(|| "unable to resolve home directory".to_owned())?;
    let cmd = resolve_veon_daemon_command();
    Ok(inspect_mcp_registrations(&home, &cmd))
}

#[tauri::command]
pub fn register_mcp_client_config(
    client: &str,
    daemon_command: Option<&str>,
) -> Result<McpClientRegistrationStatus, String> {
    let home = dirs::home_dir().ok_or_else(|| "unable to resolve home directory".to_owned())?;
    let cmd = daemon_command
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(resolve_veon_daemon_command, str::to_owned);
    register_mcp_client(&home, client, &cmd).map_err(|e| e.to_string())
}
