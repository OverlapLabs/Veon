use tauri::State;
use veon_protocol::{
    InviteTeammateRequest, RoomId, RoomInvitation, RoomInvitationId, RoomSnapshotPayload,
};

use crate::http_proxy::{delete_json, get_json, post_empty, post_with_approval};
use crate::state::DesktopState;

#[tauri::command]
pub async fn list_invitations(
    state: State<'_, DesktopState>,
) -> Result<Vec<RoomInvitation>, String> {
    get_json(&state, "/api/v1/invitations").await
}

#[tauri::command]
pub async fn invite_teammate(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: InviteTeammateRequest,
    stage_id: Option<String>,
) -> Result<RoomInvitation, String> {
    if request
        .question
        .as_ref()
        .is_some_and(|text| !veon_bridge::scrub_outbound_text(text).is_clean())
    {
        return Err("请核对脱敏后的邀请问题".into());
    }
    post_with_approval(
        &state,
        &format!("/api/v1/rooms/{room_id}/invitations"),
        &request,
        stage_id.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn accept_invitation(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
) -> Result<RoomSnapshotPayload, String> {
    post_empty(&state, &format!("/api/v1/invitations/{id}/accept")).await
}

#[tauri::command]
pub async fn dismiss_invitation(
    state: State<'_, DesktopState>,
    id: RoomInvitationId,
) -> Result<(), String> {
    delete_json(&state, &format!("/api/v1/invitations/{id}")).await
}

#[tauri::command]
pub async fn snooze_invitation(
    state: State<'_, DesktopState>,
    id: veon_protocol::RoomInvitationId,
) -> Result<veon_protocol::RoomInvitation, String> {
    crate::http_proxy::post_empty(&state, &format!("/api/v1/invitations/{id}/later")).await
}
