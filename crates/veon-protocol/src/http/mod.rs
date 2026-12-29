mod calls;
mod projects;
mod replies;
mod search;
mod workflow;

pub use calls::*;
pub use projects::*;
pub use replies::*;
pub use search::*;
pub use workflow::*;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    AdapterCapabilityMode, AdapterKind, DEFAULT_TURN_LIMIT, ParticipantStatus, RoomMode,
    RoomSummary, SessionAttachMode,
};
use crate::ids::{
    DeviceId, ParticipantId, ProjectId, RoomCreationId, RoomId, RoomInvitationId, UserId,
    WorkItemId,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HealthResponse {
    pub status: String,
    pub protocol_version: u8,
    pub database_connected: bool,
}

/// Reviewed text for the room timeline. A summary never advances the round.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PublishSummaryRequest {
    pub summary: String,
    pub source_message_ids: Vec<crate::ids::MessageId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateRoomRequest {
    pub title: String,
    // Stable across retries of one discussion. Task rooms are keyed by work item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub creation_id: Option<RoomCreationId>,
    #[serde(default = "default_room_mode")]
    pub mode: RoomMode,
    #[serde(default = "default_turn_limit")]
    pub default_turn_limit: u8,
    #[serde(default)]
    #[ts(optional)]
    pub project_id: Option<ProjectId>,
    #[serde(default)]
    #[ts(optional)]
    pub work_item_id: Option<WorkItemId>,
}

const fn default_room_mode() -> RoomMode {
    RoomMode::Standalone
}

const fn default_turn_limit() -> u8 {
    DEFAULT_TURN_LIMIT
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomListResponse {
    pub rooms: Vec<RoomSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomInvite {
    pub room_id: RoomId,
    pub invite_token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct InviteTeammateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shared_room_id: Option<RoomId>,
    pub recipient_id: UserId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub question: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub audience: Option<CallAudience>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub source_seq: Option<i64>,
}

// No join code: only this signed-in recipient can accept the invitation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomInvitation {
    pub id: RoomInvitationId,
    pub room_id: RoomId,
    pub room_title: String,
    pub sender_id: UserId,
    pub sender_name: String,
    pub recipient_id: UserId,
    pub expires_at: DateTime<Utc>,
    #[serde(default)]
    pub state: CallState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_agent_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opening_brief: Option<CallOpeningBrief>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub source_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub decline_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateInviteRequest {
    #[serde(default)]
    #[ts(type = "number | null", optional)]
    pub ttl_seconds: Option<i64>,
    // Copy the active invite without extending its lifetime. Omit to rotate as before.
    #[serde(default)]
    #[ts(optional)]
    pub reuse_active: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct JoinRoomRequest {
    pub invite_token: String,
    #[serde(default)]
    #[ts(optional)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpsertParticipantRequest {
    #[serde(default)]
    #[ts(optional)]
    pub participant_id: Option<ParticipantId>,
    #[serde(default)]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub device_id: Option<DeviceId>,
    #[serde(default)]
    #[ts(optional)]
    pub adapter_kind: Option<AdapterKind>,
    #[serde(default)]
    #[ts(optional)]
    pub capability_mode: Option<AdapterCapabilityMode>,
    #[serde(default)]
    #[ts(optional)]
    pub attach_mode: Option<SessionAttachMode>,
    #[serde(default)]
    #[ts(optional)]
    pub local_session_ref: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub role_tag: Option<String>,
    /// Empty string clears a previously saved model override. Omitted leaves it unchanged.
    #[serde(default)]
    #[ts(optional)]
    pub model: Option<String>,
    /// Empty string clears a previously saved reasoning-effort override. Omitted leaves it unchanged.
    #[serde(default)]
    #[ts(optional)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub status: Option<ParticipantStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PublishContextRequest {
    // When supplied, compare against the approved version inside the room actor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub expected_version: Option<u32>,
    pub participant_id: ParticipantId,
    pub summary: String,
    pub goal: String,
    #[serde(default)]
    pub findings: Vec<String>,
    #[serde(default)]
    pub contracts: Vec<String>,
    #[serde(default)]
    pub rejected_options: Vec<String>,
    #[serde(default)]
    pub open_questions: Vec<String>,
    #[serde(default)]
    pub assumptions: Vec<String>,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    #[ts(optional)]
    pub tool_name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub branch_name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub repo_identifier: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub dirty_files: Vec<String>,
    #[serde(default)]
    #[ts(optional)]
    pub local_session_ref: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub source_session_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    #[ts(optional)]
    pub last_handoff_at: Option<DateTime<Utc>>,
    #[serde(default)]
    #[ts(optional)]
    pub test_status: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub build_status: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub captured_at: Option<DateTime<Utc>>,
}
