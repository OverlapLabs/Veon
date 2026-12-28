use tauri::State;
use veon_protocol::{RoomSearchPage, RoomSearchRequest};

use crate::{http_proxy::post_json, state::DesktopState};

#[tauri::command]
pub async fn search_room_history(
    state: State<'_, DesktopState>,
    request: RoomSearchRequest,
) -> Result<RoomSearchPage, String> {
    post_json(&state, "/api/v1/rooms/search", &request).await
}
