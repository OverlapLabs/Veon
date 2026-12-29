use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use veon_protocol::{
    AmendDecisionRequest, ConfirmDecisionRequest, DecisionAckPayload, DecisionId, DecisionRecord,
    ReportHandoffAckRequest, RoomId, RoomSummary, UpdateRoomGovernanceRequest,
    UpsertDecisionDraftRequest, VerifyDecisionRequest,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_rooms::{require_human_member, require_room, validate_agent_owner};

const HUMAN_SIGNOFF: &str = "human_signoff";

pub(crate) async fn upsert_decision_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<UpsertDecisionDraftRequest>,
) -> Result<Json<DecisionRecord>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let draft = handle.upsert_decision_draft(user.user_id, req).await?;
    Ok(Json(draft))
}

pub(crate) async fn approve_decision_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, decision_id)): Path<(RoomId, DecisionId)>,
    body: axum::body::Bytes,
) -> Result<Json<DecisionRecord>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let request = if body.is_empty() {
        veon_protocol::ApproveDecisionDraftRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|err| {
            ServerError::InvalidPayload(format!("invalid approval request: {err}"))
        })?
    };
    let updated = handle
        .approve_decision_draft(user.user_id, decision_id, request)
        .await?;
    Ok(Json(updated))
}

pub(crate) async fn confirm_decision(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, decision_id)): Path<(RoomId, DecisionId)>,
    body: axum::body::Bytes,
) -> Result<Json<DecisionRecord>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let req: ConfirmDecisionRequest = if body.is_empty() {
        ConfirmDecisionRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| ServerError::InvalidPayload(format!("invalid confirm request: {err}")))?
    };
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let confirmed = handle
        .confirm_decision(user.user_id, decision_id, req)
        .await?;
    Ok(Json(confirmed))
}

pub(crate) async fn amend_decision(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, decision_id)): Path<(RoomId, DecisionId)>,
    body: axum::body::Bytes,
) -> Result<Json<DecisionRecord>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let req: AmendDecisionRequest = if body.is_empty() {
        AmendDecisionRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| ServerError::InvalidPayload(format!("invalid amend request: {err}")))?
    };
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let draft = handle
        .amend_decision(user.user_id, decision_id, req)
        .await?;
    Ok(Json(draft))
}

pub(crate) async fn verify_decision(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, decision_id)): Path<(RoomId, DecisionId)>,
    Json(mut req): Json<VerifyDecisionRequest>,
) -> Result<Json<DecisionRecord>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    // Older clients send a user reference. Only the authenticated reviewer can sign.
    for ev in &mut req.evidences {
        if ev.kind.trim().eq_ignore_ascii_case(HUMAN_SIGNOFF) {
            HUMAN_SIGNOFF.clone_into(&mut ev.kind);
            ev.reference = user.signoff_reference();
        }
    }
    let verified = handle
        .verify_decision(user.user_id, decision_id, req)
        .await?;
    Ok(Json(verified))
}

pub(crate) async fn report_handoff_ack(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, decision_id)): Path<(RoomId, DecisionId)>,
    Json(req): Json<ReportHandoffAckRequest>,
) -> Result<Json<DecisionRecord>, ServerError> {
    use veon_protocol::SessionDeliveryResult::{Busy, Delivered, Manual, Unconfirmed};
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let target = meta
        .participants
        .iter()
        .find(|p| p.id == req.participant_id)
        .ok_or_else(|| {
            ServerError::NotFound(format!("participant {} not found", req.participant_id))
        })?;
    validate_agent_owner(target, user.user_id)?;

    let local_delivery = match (req.file_written, req.session_delivery) {
        (Some(true), Some(Delivered)) => Some("veon:original"),
        (Some(true), Some(Busy)) => Some("veon:busy"),
        (Some(true), Some(Unconfirmed)) => Some("veon:unconfirmed"),
        (Some(true), Some(Manual) | None) => Some("veon:file"),
        (_, None) => None,
        _ => return Err(ServerError::InvalidPayload("缺少本地写入回执。".into())),
    };
    let detail = match (req.detail, req.handoff_strategy) {
        (Some(text), Some(strategy)) if !text.trim().is_empty() => {
            Some(format!("{} (strategy: {:?})", text.trim(), strategy))
        }
        (Some(text), _) if !text.trim().is_empty() => Some(text.trim().to_owned()),
        (_, Some(strategy)) => Some(format!("strategy: {strategy:?}")),
        _ => None,
    };

    let updated = handle
        .report_handoff_result(
            DecisionAckPayload {
                decision_id,
                room_id,
                participant_id: req.participant_id,
                status: req.status,
                detail,
            },
            local_delivery,
        )
        .await?;
    Ok(Json(updated))
}

pub(crate) async fn update_room_governance(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<UpdateRoomGovernanceRequest>,
) -> Result<Json<RoomSummary>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let updated = handle.update_governance(user.user_id, req).await?;
    Ok(Json(updated))
}
