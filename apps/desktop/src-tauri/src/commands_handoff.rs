use tauri::State;
use veon_bridge::adapter::LocalHandoffStatus;
use veon_protocol::{ParticipantId, RoomId, RoomSnapshotPayload};

use crate::http_proxy::get_json;
use crate::state::DesktopState;

/// Only the room id is used by the network request. The preview and delivery stay local.
#[tauri::command]
pub async fn send_local_handoff(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
    expected_session_id: String,
    request_id: String,
    text: String,
) -> Result<LocalHandoffStatus, String> {
    let Ok(client) = state.active_client().await else {
        return Ok(LocalHandoffStatus::Manual);
    };
    let Ok(snapshot) =
        get_json::<RoomSnapshotPayload>(&state, &format!("/api/v1/rooms/{room_id}")).await
    else {
        return Ok(LocalHandoffStatus::Manual);
    };
    if snapshot.room.id != room_id {
        return Ok(LocalHandoffStatus::Manual);
    }
    Ok(client
        .send_local_handoff(
            &snapshot,
            participant_id,
            &expected_session_id,
            &request_id,
            &text,
        )
        .await)
}
