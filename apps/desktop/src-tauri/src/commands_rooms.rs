use tauri::State;
use veon_bridge::scrub_publish_context_request;
use veon_protocol::{
    AlignContinuePayload, AlignStartPayload, ContextPacket, CreateInviteRequest, CreateRoomRequest,
    DecisionCreatePayload, HealthResponse, JoinRoomRequest, MessageAttachment, MessageSendPayload,
    ParticipantId, ParticipantSummary, PublishContextRequest, RoomCreationId, RoomId, RoomInvite,
    RoomListResponse, RoomSnapshotPayload, RoomSummary, TurnStopPayload, UpsertParticipantRequest,
    WsEvent,
};

use crate::http_proxy::{
    check_server_health, delete_json, get_bytes, get_json, post_empty, post_json,
};
use crate::state::DesktopState;

#[tauri::command]
pub async fn check_health(
    state: State<'_, DesktopState>,
    server_url: String,
) -> Result<HealthResponse, String> {
    check_server_health(&state.http, &server_url).await
}

#[tauri::command]
pub async fn list_rooms(
    state: State<'_, DesktopState>,
    include_archived: Option<bool>,
) -> Result<RoomListResponse, String> {
    let query = match include_archived {
        Some(false) => "/api/v1/rooms?include_archived=false",
        _ => "/api/v1/rooms?include_archived=true",
    };
    get_json(&state, query).await
}

#[tauri::command]
pub async fn create_room(
    state: State<'_, DesktopState>,
    request: CreateRoomRequest,
) -> Result<RoomSnapshotPayload, String> {
    post_json(&state, "/api/v1/rooms", &request).await
}

#[tauri::command]
pub async fn get_created_room(
    state: State<'_, DesktopState>,
    creation_id: RoomCreationId,
) -> Result<Option<RoomSnapshotPayload>, String> {
    get_json(&state, &format!("/api/v1/rooms/creations/{creation_id}")).await
}

#[tauri::command]
pub async fn get_room_snapshot(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    after_seq: Option<i64>,
    before_seq: Option<i64>,
    limit: Option<usize>,
    omit_attachment_data: Option<bool>,
) -> Result<RoomSnapshotPayload, String> {
    let mut params = Vec::new();
    if let Some(seq) = after_seq {
        params.push(format!("after_seq={seq}"));
    }
    if let Some(seq) = before_seq {
        params.push(format!("before_seq={seq}"));
    }
    if let Some(n) = limit {
        params.push(format!("limit={n}"));
    }
    if omit_attachment_data == Some(true) {
        params.push("omit_attachment_data=true".to_owned());
    }
    let path = if params.is_empty() {
        format!("/api/v1/rooms/{room_id}")
    } else {
        format!("/api/v1/rooms/{room_id}?{}", params.join("&"))
    };
    get_json(&state, &path).await
}

#[tauri::command]
pub async fn get_message_attachment(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    message_id: veon_protocol::MessageId,
    index: usize,
) -> Result<tauri::ipc::Response, String> {
    let bytes = get_bytes(
        &state,
        &format!("/api/v1/rooms/{room_id}/messages/{message_id}/attachments/{index}"),
    )
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn archive_room(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<RoomSummary, String> {
    post_empty(&state, &format!("/api/v1/rooms/{room_id}/archive")).await
}

#[tauri::command]
pub async fn unarchive_room(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<RoomSummary, String> {
    post_empty(&state, &format!("/api/v1/rooms/{room_id}/unarchive")).await
}

#[tauri::command]
pub async fn create_invite(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    ttl_seconds: Option<i64>,
    reuse_active: Option<bool>,
) -> Result<RoomInvite, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/invites"),
        &CreateInviteRequest {
            ttl_seconds,
            reuse_active,
        },
    )
    .await
}

#[tauri::command]
pub async fn join_room(
    state: State<'_, DesktopState>,
    request: JoinRoomRequest,
) -> Result<RoomSnapshotPayload, String> {
    post_json(&state, "/api/v1/rooms/join", &request).await
}

#[tauri::command]
pub async fn upsert_participant(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: UpsertParticipantRequest,
) -> Result<ParticipantSummary, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/participants"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn detach_participant(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<ParticipantSummary, String> {
    delete_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/participants/{participant_id}"),
    )
    .await
}

#[tauri::command]
pub async fn publish_context(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    mut request: PublishContextRequest,
) -> Result<ContextPacket, String> {
    let workspace_root = match state.active_client().await {
        Ok(client) => {
            client
                .workspace_root_for(room_id, request.participant_id)
                .await
        }
        Err(_) => None,
    };
    let _ = scrub_publish_context_request(&mut request, workspace_root.as_deref());
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/context"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn subscribe_room(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    last_seq: Option<i64>,
    message_limit: Option<u32>,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .subscribe_room_with_limit(room_id, last_seq, message_limit)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn unsubscribe_room(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .unsubscribe_room(room_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    content: String,
    mentions: Vec<ParticipantId>,
    attachments: Option<Vec<MessageAttachment>>,
    reply_to_seq: Option<i64>,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .send_event(WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content,
            mentions,
            attachments: attachments.unwrap_or_default(),
            reply_to_seq,
        }))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn start_alignment(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .send_event(WsEvent::AlignStart(AlignStartPayload { room_id }))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn continue_alignment(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    extra_turns: Option<u8>,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .send_event(WsEvent::AlignContinue(AlignContinuePayload {
            room_id,
            extra_turns,
        }))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn stop_turn(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: Option<ParticipantId>,
    turn_run_id: Option<veon_protocol::TurnRunId>,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .send_event(WsEvent::TurnStop(TurnStopPayload {
            room_id,
            participant_id,
            turn_run_id,
        }))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_decision(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    content: String,
    source_message_ids: Vec<veon_protocol::MessageId>,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .send_event(WsEvent::DecisionCreate(DecisionCreatePayload {
            room_id,
            content,
            source_message_ids,
        }))
        .await
        .map_err(|e| e.to_string())
}
