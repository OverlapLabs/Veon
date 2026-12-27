mod workflow;

pub use workflow::*;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    AdapterCapabilityMode, AdapterKind, DEFAULT_TURN_LIMIT, ParticipantStatus, Project,
    ProjectRole, ProjectSnapshot, ProjectStatus, RoomMode, RoomSummary, SessionAttachMode,
    UncertaintyLevel, WorkItemStatus,
};
use crate::ids::{
    DecisionId, DeviceId, MilestoneId, ParticipantId, ProjectId, RoomId, UserId, WorkItemId,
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
    pub participant_id: ParticipantId,
    pub summary: String,
    pub goal: String,
    #[serde(default)]
    pub findings: Vec<String>,
    #[serde(default)]
    pub contracts: Vec<String>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateProjectRequest {
    pub name: String,
    #[serde(default)]
    #[ts(optional)]
    pub repository: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub goal: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub status: Option<ProjectStatus>,
    #[serde(default)]
    #[ts(optional)]
    pub start_date: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub due_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateProjectRequest {
    #[serde(default)]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub repository: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub goal: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub status: Option<ProjectStatus>,
    #[serde(default)]
    #[ts(optional)]
    pub start_date: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub due_date: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SetProjectMemberRequest {
    pub user_id: UserId,
    #[serde(default)]
    #[ts(optional)]
    pub role: Option<ProjectRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectListResponse {
    pub projects: Vec<Project>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateMilestoneRequest {
    pub title: String,
    pub target_outcome: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateWorkItemRequest {
    #[serde(default)]
    #[ts(optional)]
    pub due_date: Option<String>,
    pub title: String,
    pub target_outcome: String,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    #[serde(default)]
    #[ts(optional)]
    pub milestone_id: Option<MilestoneId>,
    #[serde(default)]
    #[ts(optional)]
    pub owner_user_id: Option<UserId>,
    #[serde(default)]
    pub uncertainty: Option<UncertaintyLevel>,
    #[serde(default)]
    #[ts(optional)]
    pub effort_estimate: Option<String>,
    #[serde(default)]
    pub depends_on_work_item_ids: Vec<WorkItemId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateWorkItemRequest {
    #[serde(default)]
    #[ts(optional)]
    pub due_date: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub blocked_reason: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub target_outcome: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub acceptance_criteria: Option<Vec<String>>,
    #[serde(default)]
    #[ts(optional)]
    pub milestone_id: Option<MilestoneId>,
    #[serde(default)]
    #[ts(optional)]
    pub clear_milestone: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub owner_user_id: Option<UserId>,
    #[serde(default)]
    #[ts(optional)]
    pub clear_owner: Option<bool>,
    #[serde(default)]
    #[ts(optional)]
    pub depends_on_work_item_ids: Option<Vec<WorkItemId>>,
    #[serde(default)]
    #[ts(optional)]
    pub effort_estimate: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub uncertainty: Option<UncertaintyLevel>,
    #[serde(default)]
    #[ts(optional)]
    pub status: Option<WorkItemStatus>,
    // Explicit acceptance note. The server supplies the reviewer identity and timestamp.
    #[serde(default)]
    #[ts(optional)]
    pub manual_signoff: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LinkProjectRoomRequest {
    pub room_id: RoomId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LinkWorkItemRoomRequest {
    pub room_id: RoomId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectResponse {
    pub snapshot: ProjectSnapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ApplyRoadmapPatchRequest {
    pub source_decision_id: DecisionId,
    pub operations: Vec<crate::domain::RoadmapPatchOp>,
    #[serde(default)]
    pub ai_provenance: Option<crate::domain::AiProvenance>,
}

impl From<ProjectSnapshot> for ProjectResponse {
    fn from(snapshot: ProjectSnapshot) -> Self {
        Self { snapshot }
    }
}
