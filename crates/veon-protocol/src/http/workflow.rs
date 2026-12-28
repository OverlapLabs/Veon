use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::{
    AgentActionItem, AiProvenance, CheckpointKind, DecisionAckStatus, DecisionKind,
    HandoffStrategy, RejectedOption, RoomGovernancePolicy, VerificationStatus,
};
use crate::ids::{DecisionId, MessageId, ParticipantId, UserId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateCheckpointRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignment: Option<crate::AssignmentRef>,
    pub kind: CheckpointKind,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    #[ts(optional)]
    pub discussion_review: Option<crate::DiscussionReview>,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    #[serde(default)]
    #[ts(optional)]
    pub ai_provenance: Option<AiProvenance>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpsertDecisionDraftRequest {
    #[serde(default)]
    #[ts(optional)]
    pub decision_id: Option<DecisionId>,
    #[serde(default)]
    pub title: String,
    pub content: String,
    #[serde(default)]
    #[ts(optional)]
    pub decision_kind: Option<DecisionKind>,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    /// When provided, overrides auto-collected referenced files so humans can exclude unrelated ones.
    #[serde(default)]
    #[ts(optional)]
    pub referenced_files: Option<Vec<String>>,
    #[serde(default)]
    #[ts(optional)]
    pub expected_revision: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub discussion_review: Option<crate::DiscussionReview>,
    #[serde(default)]
    pub rejected_options: Vec<RejectedOption>,
    #[serde(default)]
    pub agent_actions: Vec<AgentActionItem>,
    #[serde(default)]
    pub required_approver_user_ids: Vec<UserId>,
    #[serde(default)]
    #[ts(optional)]
    pub ai_provenance: Option<AiProvenance>,
    #[serde(default)]
    #[ts(optional)]
    pub supersedes_decision_id: Option<DecisionId>,
    // Stable decision ID for an insert only. Updates require decision_id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub creation_id: Option<DecisionId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ApproveDecisionDraftRequest {
    #[serde(default)]
    #[ts(optional)]
    pub expected_revision: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub discussion_review: Option<crate::DiscussionReview>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ConfirmDecisionRequest {
    #[serde(default)]
    #[ts(optional)]
    pub expected_revision: Option<u32>,
    #[serde(default)]
    #[ts(optional)]
    pub discussion_review: Option<crate::DiscussionReview>,
    // Only these explicitly assigned room agents receive a handoff on confirmation.
    #[serde(default)]
    #[ts(optional)]
    pub handoff_participant_ids: Option<Vec<ParticipantId>>,
    #[serde(default)]
    pub emergency_override: bool,
    #[serde(default)]
    #[ts(optional)]
    pub emergency_reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AmendDecisionRequest {
    #[serde(default)]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AddEvidenceRequest {
    pub kind: String,
    pub reference: String,
    pub summary: String,
    #[serde(default)]
    #[ts(optional)]
    pub verification_status: Option<VerificationStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct VerifyDecisionRequest {
    // Assessments are append-only. Zero means the reviewer saw no previous evidence.
    #[serde(default)]
    #[ts(optional)]
    pub expected_evidence_count: Option<u32>,
    pub evidences: Vec<AddEvidenceRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum SessionDeliveryResult {
    Delivered,
    Busy,
    Unconfirmed,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReportHandoffAckRequest {
    // Actual adapter outcome. Never infer session delivery from a file write.
    #[serde(default)]
    #[ts(optional)]
    pub session_delivery: Option<SessionDeliveryResult>,
    // Explicit file result from local writeback, never inferred from a requested strategy.
    #[serde(default)]
    #[ts(optional)]
    pub file_written: Option<bool>,
    pub participant_id: ParticipantId,
    pub status: DecisionAckStatus,
    #[serde(default)]
    #[ts(optional)]
    pub detail: Option<String>,
    #[serde(default)]
    #[ts(optional)]
    pub handoff_strategy: Option<HandoffStrategy>,
}

/// Explicit assignment updates keep older governance editors from clearing the selection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionAgentChoice {
    Auto,
    Participant(ParticipantId),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateRoomGovernanceRequest {
    // Agent selection and the rules form are independent edits. Clients supply
    // only the baseline of the settings that they actually reviewed.
    #[serde(default)]
    #[ts(optional)]
    pub expected_decision_agent: Option<DecisionAgentChoice>,
    #[serde(default)]
    #[ts(optional)]
    pub expected_dri_user_id: Option<UserId>,
    #[serde(default)]
    #[ts(optional)]
    pub expected_governance_policy: Option<RoomGovernancePolicy>,
    #[serde(default)]
    #[ts(optional)]
    pub decision_agent: Option<DecisionAgentChoice>,
    #[serde(default)]
    #[ts(optional)]
    pub dri_user_id: Option<UserId>,
    #[serde(default)]
    #[ts(optional)]
    pub governance_policy: Option<RoomGovernancePolicy>,
}
