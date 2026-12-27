use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    Project, ProjectRole, ProjectSnapshot, ProjectStatus, UncertaintyLevel, VerificationStatus,
    WorkItem, WorkItemStatus,
};
use crate::ids::{DecisionId, EvidenceId, MilestoneId, ProjectId, RoomId, UserId, WorkItemId};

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

// Only the reviewed item participates in conflict detection. Omit room links,
// evidence text and references, which the form never edits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorkItemReview {
    pub id: WorkItemId,
    pub title: String,
    pub target_outcome: String,
    pub acceptance_criteria: BTreeSet<String>,
    pub status: WorkItemStatus,
    pub blocked_reason: Option<String>,
    pub due_date: Option<chrono::NaiveDate>,
    pub owner_user_id: Option<UserId>,
    pub milestone_id: Option<MilestoneId>,
    pub uncertainty: UncertaintyLevel,
    pub effort_estimate: Option<String>,
    pub depends_on_work_item_ids: BTreeSet<WorkItemId>,
    pub linked_decision_ids: BTreeSet<DecisionId>,
    pub evidence: Vec<(EvidenceId, VerificationStatus)>,
}

impl From<&WorkItem> for WorkItemReview {
    fn from(item: &WorkItem) -> Self {
        Self {
            id: item.id,
            title: item.title.clone(),
            target_outcome: item.target_outcome.clone(),
            acceptance_criteria: item
                .acceptance_criteria
                .iter()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect(),
            status: item.status,
            blocked_reason: item.blocked_reason.clone(),
            due_date: item.due_date,
            owner_user_id: item.owner_user_id,
            milestone_id: item.milestone_id,
            uncertainty: item.uncertainty,
            effort_estimate: item.effort_estimate.clone(),
            depends_on_work_item_ids: item.depends_on_work_item_ids.iter().copied().collect(),
            linked_decision_ids: item.linked_decision_ids.iter().copied().collect(),
            evidence: item
                .verification_evidences
                .iter()
                .map(|ev| (ev.id, ev.verification_status))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AddWorkItemEvidenceRequest {
    #[serde(default)]
    #[ts(optional)]
    pub expected_work_item: Option<WorkItemReview>,
    #[serde(flatten)]
    #[ts(flatten)]
    pub evidence: super::AddEvidenceRequest,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateWorkItemRequest {
    #[serde(default)]
    #[ts(optional)]
    pub expected_work_item: Option<WorkItemReview>,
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
pub struct RoomLinkReview {
    // The source room's current association. Null explicitly means unlinked.
    pub project_id: Option<ProjectId>,
    pub work_item_id: Option<WorkItemId>,
    // The destination work item's current room, if any.
    pub target_room_id: Option<RoomId>,
    // Review the public versions when changing the sharing scope.
    #[serde(default)]
    #[ts(optional)]
    pub published_decision_ids: Option<BTreeSet<DecisionId>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomUnlinkReview {
    // A guarded unlink names both ends. A room without a work item is project-only.
    #[serde(default)]
    #[ts(optional)]
    pub expected_room_id: Option<RoomId>,
    #[serde(default)]
    #[ts(optional)]
    pub expected_work_item_id: Option<WorkItemId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LinkProjectRoomRequest {
    pub room_id: RoomId,
    #[serde(default)]
    #[ts(optional)]
    pub expected_link: Option<RoomLinkReview>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LinkWorkItemRoomRequest {
    pub room_id: RoomId,
    #[serde(default)]
    #[ts(optional)]
    pub expected_link: Option<RoomLinkReview>,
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
