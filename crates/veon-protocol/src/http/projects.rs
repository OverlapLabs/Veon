use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    Project, ProjectRole, ProjectSnapshot, ProjectStatus, UncertaintyLevel, WorkItemStatus,
};
use crate::ids::{DecisionId, MilestoneId, RoomId, UserId, WorkItemId};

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
