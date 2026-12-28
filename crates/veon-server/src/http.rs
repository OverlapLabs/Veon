use std::sync::Arc;

use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use sqlx::PgPool;
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use veon_protocol::{
    CreateRoomRequest, HealthResponse, PROTOCOL_VERSION, ParticipantId, ParticipantKind,
    ParticipantStatus, ParticipantSummary, RoomCreationId, RoomId, RoomMode, RoomSnapshotPayload,
};

use crate::actor::{RoomRegistry, SnapshotQuery};
use crate::auth::{AuthProvider, AuthenticatedUser};
use crate::error::ServerError;
use crate::http_checkpoints::{create_checkpoint, publish_summary, resolve_checkpoint};
use crate::http_decisions::{
    amend_decision, approve_decision_draft, confirm_decision, report_handoff_ack,
    update_room_governance, upsert_decision_draft, verify_decision,
};
use crate::http_participants::{detach_participant, upsert_participant};
use crate::http_project_patches::{
    add_work_item_evidence, apply_roadmap_patch, rollback_roadmap_patch,
};
use crate::http_project_rooms::{
    create_work_item_room, link_project_room, link_work_item_room, unlink_project_room,
    unlink_work_item_room,
};
use crate::http_projects::{
    create_milestone, create_project, create_work_item, get_project, list_projects,
    update_work_item,
};
use crate::http_rooms::{
    archive_room, create_invite, get_message_attachment, join_room, list_rooms, publish_context,
    require_human_member, require_room, unarchive_room,
};
use crate::ws::handle_socket;

#[derive(Clone)]
pub struct AppState {
    pub auth: Arc<dyn AuthProvider>,
    pub rooms: RoomRegistry,
    pub db: Option<PgPool>,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .merge(crate::http_rooms::invitations::routes())
        .merge(crate::http_rooms::calls::routes())
        .route("/healthz", get(healthz))
        .route("/api/v1/rooms", get(list_rooms).post(create_room))
        .route("/api/v1/rooms/search", post(crate::http_rooms::search))
        .route(
            "/api/v1/rooms/creations/{creation_id}",
            get(get_created_room),
        )
        .route("/api/v1/rooms/join", post(join_room))
        .route("/api/v1/rooms/{room_id}", get(get_room_snapshot))
        .route(
            "/api/v1/rooms/{room_id}/messages/{message_id}/attachments/{index}",
            get(get_message_attachment),
        )
        .route("/api/v1/rooms/{room_id}/archive", post(archive_room))
        .route("/api/v1/rooms/{room_id}/unarchive", post(unarchive_room))
        .route("/api/v1/rooms/{room_id}/invites", post(create_invite))
        .route(
            "/api/v1/rooms/{room_id}/participants",
            post(upsert_participant),
        )
        .route(
            "/api/v1/rooms/{room_id}/participants/{participant_id}",
            delete(detach_participant),
        )
        .route("/api/v1/rooms/{room_id}/context", post(publish_context))
        .route("/api/v1/rooms/{room_id}/summaries", post(publish_summary))
        .route(
            "/api/v1/rooms/{room_id}/checkpoints",
            post(create_checkpoint),
        )
        .route(
            "/api/v1/rooms/{room_id}/checkpoints/{checkpoint_id}/resolve",
            post(resolve_checkpoint),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/draft",
            post(upsert_decision_draft),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/{decision_id}/approve",
            post(approve_decision_draft),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/{decision_id}/confirm",
            post(confirm_decision),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/{decision_id}/amend",
            post(amend_decision),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/{decision_id}/verify",
            post(verify_decision),
        )
        .route(
            "/api/v1/rooms/{room_id}/decisions/{decision_id}/handoff-ack",
            post(report_handoff_ack),
        )
        .route(
            "/api/v1/rooms/{room_id}/governance",
            patch(update_room_governance),
        )
        .merge(project_routes())
        .route("/ws", get(ws_upgrade))
        .layer(CompressionLayer::new())
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn project_routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/projects", get(list_projects).post(create_project))
        .route(
            "/api/v1/projects/{project_id}",
            get(get_project).patch(crate::project_lifecycle::update_project),
        )
        .route(
            "/api/v1/projects/{project_id}/members",
            patch(crate::project_lifecycle::set_member),
        )
        .route(
            "/api/v1/projects/{project_id}/rooms",
            post(link_project_room),
        )
        .route(
            "/api/v1/projects/{project_id}/rooms/{room_id}",
            delete(unlink_project_room),
        )
        .route(
            "/api/v1/projects/{project_id}/milestones",
            post(create_milestone),
        )
        .route(
            "/api/v1/projects/{project_id}/work-items",
            post(create_work_item),
        )
        .route(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}",
            patch(update_work_item),
        )
        .route(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}/evidences",
            post(add_work_item_evidence),
        )
        .route(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}/room",
            post(create_work_item_room).delete(unlink_work_item_room),
        )
        .route(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}/room/link",
            post(link_work_item_room),
        )
        .route(
            "/api/v1/projects/{project_id}/patches",
            post(apply_roadmap_patch),
        )
        .route(
            "/api/v1/projects/{project_id}/patches/{patch_id}/rollback",
            post(rollback_roadmap_patch),
        )
}

async fn healthz(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".to_owned(),
        protocol_version: PROTOCOL_VERSION,
        database_connected: state.db.is_some(),
    })
}

pub(crate) async fn authenticate_headers(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthenticatedUser, ServerError> {
    let raw = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ServerError::Unauthorized("missing Authorization header".to_owned()))?;
    let token = raw
        .strip_prefix("Bearer ")
        .ok_or_else(|| ServerError::Unauthorized("expected Bearer token".to_owned()))?;
    let user = state.auth.authenticate_token(token).await?;
    state
        .rooms
        .repository()
        .upsert_user(&user, state.auth.mode())
        .await?;
    Ok(user)
}

async fn create_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    if req.title.trim().is_empty() {
        return Err(ServerError::InvalidPayload(
            "room title cannot be empty".to_owned(),
        ));
    }

    if let Some(item_id) = req.work_item_id {
        if req.creation_id.is_some() {
            return Err(ServerError::InvalidPayload(
                "task rooms use the work item as their key".into(),
            ));
        }
        let project_id = req.project_id.ok_or_else(|| {
            ServerError::InvalidPayload("work item requires a project".to_owned())
        })?;
        return crate::http_project_rooms::open_task_room(
            &state,
            user,
            project_id,
            item_id,
            Some(req.title.trim().to_owned()),
            req.default_turn_limit,
        )
        .await;
    }
    if let Some(project_id) = req.project_id {
        crate::http_projects::load_owned_project(&state, project_id, user.user_id).await?;
    }
    let mut room = RoomRegistry::new_summary(
        req.title.trim().to_owned(),
        req.mode,
        req.default_turn_limit,
        user.user_id,
    );
    if req.project_id.is_some() {
        room.mode = RoomMode::Standalone;
        room.project_id = req.project_id;
    }
    let id = state
        .rooms
        .repository()
        .create_discussion(crate::repo::DiscussionCreation {
            room: &room,
            creator: &room_creator(room.id, user),
            creation_id: req.creation_id,
        })
        .await?;
    let snapshot = require_room(&state, id).await?.snapshot(None).await?;
    require_human_member(&snapshot.participants, room.created_by)?;
    if snapshot.room.created_by != room.created_by
        || snapshot.room.title != room.title
        || snapshot.room.mode != room.mode
        || snapshot.room.default_turn_limit != room.default_turn_limit
        || snapshot.room.project_id != room.project_id
        || snapshot.room.work_item_id.is_some()
    {
        return Err(ServerError::Conflict(
            "创建请求对应的群聊信息已变化，请核对群聊列表。".into(),
        ));
    }
    Ok(Json(snapshot))
}

async fn get_created_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(creation_id): Path<RoomCreationId>,
) -> Result<Json<Option<RoomSnapshotPayload>>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let Some(id) = state
        .rooms
        .repository()
        .created_room(user.user_id, creation_id)
        .await?
    else {
        return Ok(Json(None));
    };
    let snapshot = require_room(&state, id).await?.snapshot(None).await?;
    require_human_member(&snapshot.participants, user.user_id)?;
    Ok(Json(Some(snapshot)))
}

pub(crate) fn room_creator(room_id: RoomId, user: AuthenticatedUser) -> ParticipantSummary {
    ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Human,
        display_name: user.display_name,
        owner_user_id: user.user_id,
        device_id: None,
        adapter_kind: None,
        capability_mode: None,
        attach_mode: None,
        local_session_ref: None,
        role_tag: None,
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: false,
    }
}

#[derive(Debug, Default, serde::Deserialize)]
struct RoomSnapshotQuery {
    after_seq: Option<i64>,
    before_seq: Option<i64>,
    limit: Option<usize>,
    #[serde(default)]
    omit_attachment_data: bool,
}

async fn get_room_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Query(query): Query<RoomSnapshotQuery>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    let member = require_human_member(&meta.participants, user.user_id)?;
    let snapshot = handle
        .snapshot_query(SnapshotQuery {
            inbox_for: Some(member),
            after_seq: query.after_seq,
            before_seq: query.before_seq,
            limit: query.limit,
            omit_attachment_data: query.omit_attachment_data,
        })
        .await?;
    Ok(Json(snapshot))
}

async fn ws_upgrade(ws: WebSocketUpgrade, State(state): State<Arc<AppState>>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

#[cfg(test)]
mod project_lifecycle_tests;
