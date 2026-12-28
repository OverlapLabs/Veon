use std::collections::{HashMap, HashSet};

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::decision::{AiProvenance, DecisionRecord, EvidenceRecord};
use crate::ids::{
    ArtifactId, DecisionId, MilestoneId, ProjectId, RoadmapPatchId, RoomId, UserId, WorkItemId,
};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProjectStatus {
    Planning,
    #[default]
    Active,
    Paused,
    InReview,
    Completed,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProjectRole {
    Owner,
    Member,
    Reviewer,
    Viewer,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectMember {
    pub user_id: UserId,
    pub display_name: String,
    pub role: ProjectRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectMemberCandidate {
    pub user_id: UserId,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Project {
    pub id: ProjectId,
    pub name: String,
    pub repository: Option<String>,
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub status: ProjectStatus,
    #[serde(default)]
    pub start_date: Option<NaiveDate>,
    #[serde(default)]
    pub due_date: Option<NaiveDate>,
    #[serde(default)]
    pub members: Vec<ProjectMember>,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectSnapshot {
    pub project: Project,
    #[serde(default)]
    pub member_candidates: Vec<ProjectMemberCandidate>,
    pub milestones: Vec<Milestone>,
    pub work_items: Vec<WorkItem>,
    pub patches: Vec<RoadmapPatch>,
    // Aggregated project-level decision ledger across linked task rooms.
    #[serde(default)]
    pub decisions: Vec<DecisionRecord>,
}

impl ProjectSnapshot {
    /// A work item may have skipped one or more reviewed revisions.
    pub fn predecessors(&self, source: &DecisionRecord) -> HashSet<DecisionId> {
        let mut earlier = HashSet::new();
        let Some(mut id) = source.supersedes_decision_id else {
            return earlier;
        };
        let by_id: HashMap<_, _> = self
            .decisions
            .iter()
            .filter(|d| d.room_id == source.room_id)
            .map(|d| (d.id, d.supersedes_decision_id))
            .collect();
        while id != source.id && earlier.insert(id) {
            let Some(&Some(previous)) = by_id.get(&id) else {
                break;
            };
            id = previous;
        }
        earlier
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Milestone {
    pub id: MilestoneId,
    pub project_id: ProjectId,
    pub title: String,
    pub target_outcome: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkItemStatus {
    Backlog,
    Ready,
    InProgress,
    InReview,
    Blocked,
    Verified,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum UncertaintyLevel {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorkItem {
    pub id: WorkItemId,
    pub project_id: ProjectId,
    pub milestone_id: Option<MilestoneId>,
    pub title: String,
    pub target_outcome: String,
    pub acceptance_criteria: Vec<String>,
    pub status: WorkItemStatus,
    #[serde(default)]
    pub due_date: Option<NaiveDate>,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    pub owner_user_id: Option<UserId>,
    pub linked_decision_ids: Vec<DecisionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_assignment_id: Option<String>,
    pub task_room_id: Option<RoomId>,
    pub depends_on_work_item_ids: Vec<WorkItemId>,
    pub deliverables: Vec<ArtifactId>,
    pub verification_evidences: Vec<EvidenceRecord>,
    pub effort_estimate: Option<String>,
    pub uncertainty: UncertaintyLevel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub enum RoadmapPatchOp {
    CreateMilestone(Milestone),
    CreateWorkItem(Box<WorkItem>),
    UpdateWorkItemScope {
        work_item_id: WorkItemId,
        target_outcome: String,
        acceptance_criteria: Vec<String>,
    },
    UpdateDependencies {
        work_item_id: WorkItemId,
        depends_on_work_item_ids: Vec<WorkItemId>,
    },
    ReassignOwner {
        work_item_id: WorkItemId,
        owner_user_id: Option<UserId>,
    },
    MarkBlocked {
        work_item_id: WorkItemId,
        reason: String,
    },
    CloseOrCancelWorkItem {
        work_item_id: WorkItemId,
        cancelled: bool,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoadmapPatch {
    pub id: RoadmapPatchId,
    pub project_id: ProjectId,
    pub source_decision_id: DecisionId,
    pub operations: Vec<RoadmapPatchOp>,
    pub ai_provenance: Option<AiProvenance>,
    #[serde(default)]
    pub rolled_back_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}
