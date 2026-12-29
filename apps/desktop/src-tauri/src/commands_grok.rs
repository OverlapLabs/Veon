use tauri::State;
use veon_bridge::GrokSdkStatus;

use crate::state::DesktopState;

#[tauri::command]
pub async fn get_grok_sdk_status(state: State<'_, DesktopState>) -> Result<GrokSdkStatus, String> {
    Ok(state.registry.grok_sdk().status())
}

#[tauri::command]
pub async fn set_grok_sdk_key(
    state: State<'_, DesktopState>,
    api_key: Option<String>,
) -> Result<GrokSdkStatus, String> {
    state
        .registry
        .grok_sdk()
        .set_key(api_key)
        .await
        .map_err(|e| e.to_string())
}
