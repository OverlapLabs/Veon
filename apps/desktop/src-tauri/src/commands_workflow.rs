use tauri::State;
use veon_protocol::{
    AmendDecisionRequest, Checkpoint, CheckpointId, ConfirmDecisionRequest,
    CreateCheckpointRequest, DecisionId, DecisionRecord, ReportHandoffAckRequest, RoomId,
    RoomSummary, UpdateRoomGovernanceRequest, UpsertDecisionDraftRequest, VerifyDecisionRequest,
};

use crate::http_proxy::{patch_json, post_empty, post_json};
use crate::state::DesktopState;

#[tauri::command]
pub async fn publish_summary(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: veon_protocol::PublishSummaryRequest,
) -> Result<veon_protocol::RoomMessage, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/summaries"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn create_checkpoint(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: CreateCheckpointRequest,
) -> Result<Checkpoint, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/checkpoints"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn resolve_checkpoint(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    checkpoint_id: CheckpointId,
) -> Result<Checkpoint, String> {
    post_empty(
        &state,
        &format!("/api/v1/rooms/{room_id}/checkpoints/{checkpoint_id}/resolve"),
    )
    .await
}

#[tauri::command]
pub async fn upsert_decision_draft(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: UpsertDecisionDraftRequest,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/draft"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn approve_decision_draft(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    decision_id: DecisionId,
    request: Option<veon_protocol::ApproveDecisionDraftRequest>,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/{decision_id}/approve"),
        &request.unwrap_or_default(),
    )
    .await
}

#[tauri::command]
pub async fn confirm_decision(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    decision_id: DecisionId,
    request: ConfirmDecisionRequest,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/{decision_id}/confirm"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn amend_decision(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    decision_id: DecisionId,
    request: AmendDecisionRequest,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/{decision_id}/amend"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn verify_decision(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    decision_id: DecisionId,
    request: VerifyDecisionRequest,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/{decision_id}/verify"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn report_handoff_ack(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    decision_id: DecisionId,
    request: ReportHandoffAckRequest,
) -> Result<DecisionRecord, String> {
    post_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/decisions/{decision_id}/handoff-ack"),
        &request,
    )
    .await
}

#[tauri::command]
pub async fn update_room_governance(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    request: UpdateRoomGovernanceRequest,
) -> Result<RoomSummary, String> {
    patch_json(
        &state,
        &format!("/api/v1/rooms/{room_id}/governance"),
        &request,
    )
    .await
}
