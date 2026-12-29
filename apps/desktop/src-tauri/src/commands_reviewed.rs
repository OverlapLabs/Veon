use std::collections::hash_map::Entry;

use tauri::State;
use veon_bridge::{BridgeError, private_check::draft_reply, scrub_outbound_text};
use veon_protocol::{
    AdapterKind, CallAudience, MessageId, ReviewedReplyRequest, RoomId, RoomInvitationId,
    RoomSnapshotPayload,
};

use crate::http_proxy::{get_json, post_with_approval};
use crate::state::DesktopState;

#[tauri::command]
pub async fn invitation_audience(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
) -> Result<CallAudience, String> {
    get_json(&state, &format!("/api/v1/invitations/{id}/audience")).await
}

#[tauri::command]
pub async fn room_audience(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<CallAudience, String> {
    get_json(&state, &format!("/api/v1/rooms/{room_id}/audience")).await
}

async fn post_reviewed(
    state: &DesktopState,
    path: &str,
    request: &ReviewedReplyRequest,
    approval_id: Option<&str>,
) -> Result<RoomSnapshotPayload, String> {
    if !scrub_outbound_text(&request.content).is_clean() {
        return Err("回复含敏感信息，请脱敏后再发送".into());
    }
    post_with_approval(state, path, request, approval_id).await
}

#[tauri::command]
pub async fn reply_to_invitation(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
    request: ReviewedReplyRequest,
    stage_id: Option<String>,
) -> Result<RoomSnapshotPayload, String> {
    post_reviewed(
        &state,
        &format!("/api/v1/invitations/{id}/reply"),
        &request,
        stage_id.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn post_reviewed_reply(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    id: MessageId,
    request: ReviewedReplyRequest,
    stage_id: Option<String>,
) -> Result<RoomSnapshotPayload, String> {
    post_reviewed(
        &state,
        &format!("/api/v1/rooms/{room_id}/reviewed-replies/{id}"),
        &request,
        stage_id.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn draft_private_reply(
    state: State<'_, DesktopState>,
    id: MessageId,
    adapter_kind: AdapterKind,
    session_id: String,
    question: String,
) -> Result<String, String> {
    let adapter = state
        .registry
        .get(adapter_kind)
        .ok_or("本机未找到此 Agent")?;
    let cancel = {
        let workspace = state.session.read().await;
        let active = workspace.as_ref().ok_or("请先登录 Veon")?;
        active.account_key()?;
        active.shutdown.child_token()
    };
    match state.private_checks.lock().await.entry(id) {
        Entry::Occupied(_) => return Err("核对正在进行".into()),
        Entry::Vacant(slot) => {
            slot.insert(cancel.clone());
        }
    }
    let result = draft_reply(adapter.as_ref(), &session_id, &question, cancel.clone()).await;
    state.private_checks.lock().await.remove(&id);
    if cancel.is_cancelled() {
        return Err("已停止核对".into());
    }
    // Never surface raw CLI output, paths or credentials in the room UI.
    result.map_err(|err| match err {
        BridgeError::SessionNotFound(detail) | BridgeError::AdapterUnavailable { detail, .. } => {
            detail
        }
        BridgeError::Cancelled(_) => "已停止核对".into(),
        _ => "本机核对失败，请检查 Agent 是否可用，或改为本人回复".into(),
    })
}

#[tauri::command]
pub async fn cancel_private_reply(
    state: State<'_, DesktopState>,
    id: MessageId,
) -> Result<(), String> {
    if let Some(cancel) = state.private_checks.lock().await.get(&id) {
        cancel.cancel();
    }
    Ok(())
}
