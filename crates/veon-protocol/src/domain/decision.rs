use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::governance::DecisionKind;
use crate::ids::{CheckpointId, DecisionId, EvidenceId, MessageId, ParticipantId, RoomId, UserId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionAckStatus {
    Pending,
    Delivered,
    Adopted,
    Rejected,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DecisionStatus {
    #[default]
    Draft,
    Confirmed,
    Superseded,
}

impl<'de> Deserialize<'de> for DecisionStatus {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::from_label(&raw).ok_or_else(|| {
            serde::de::Error::unknown_variant(&raw, &["draft", "confirmed", "superseded"])
        })
    }
}

impl DecisionStatus {
    /// Accept historical values on input only. New records always use the three consensus states.
    pub fn from_label(raw: &str) -> Option<Self> {
        match raw {
            "draft" => Some(Self::Draft),
            "confirmed" | "handed_off" | "verified" => Some(Self::Confirmed),
            "superseded" => Some(Self::Superseded),
            _ => None,
        }
    }

    pub const fn is_effective_baseline(self) -> bool {
        matches!(self, Self::Confirmed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum VerificationStatus {
    #[default]
    Unknown,
    Pending,
    Verified,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RejectedOption {
    pub option: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentActionItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    #[serde(default)]
    pub participant_id: Option<ParticipantId>,
    #[serde(default)]
    pub owner_user_id: Option<UserId>,
    pub title: String,
    #[serde(default)]
    pub target_modules: Vec<String>,
    pub expected_output: String,
    #[serde(default)]
    pub boundary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub track_in_roadmap: Option<bool>,
}

impl AgentActionItem {
    pub fn is_tracked_in_roadmap(&self) -> bool {
        self.track_in_roadmap.unwrap_or(true)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AiProvenance {
    pub synthesizer: String,
    // The room participant whose bound adapter produced this decision draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub synthesizer_participant_id: Option<ParticipantId>,
    #[serde(default)]
    pub source_checkpoint_id: Option<CheckpointId>,
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub inferred_fields: Vec<String>,
    pub confidence: f32,
    pub diff_summary: String,
}

impl Eq for AiProvenance {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionDelivery {
    pub status: DeliveryStatus,
    pub detail: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DeliveryStatus {
    Delivered,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionAck {
    // The latest actual delivery survives an independent adoption or rejection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delivery: Option<DecisionDelivery>,
    pub participant_id: ParticipantId,
    pub status: DecisionAckStatus,
    pub detail: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct EvidenceRecord {
    pub id: EvidenceId,
    pub kind: String,
    pub reference: String,
    pub summary: String,
    pub verification_status: VerificationStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignment_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiscussionReview {
    pub round_id: u32,
    #[ts(type = "number")]
    pub through_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DecisionRecord {
    pub id: DecisionId,
    pub room_id: RoomId,
    pub author_user_id: UserId,
    #[serde(default)]
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub decision_kind: DecisionKind,
    /// Messages selected as the proposal or evidence for this human-approved decision.
    #[serde(default)]
    pub source_message_ids: Vec<MessageId>,
    /// The exact proposal text captured when the decision was created.
    #[serde(default)]
    pub selected_proposals: Vec<String>,
    /// Bounded room discussion context captured at decision time.
    #[serde(default)]
    pub discussion_summary: String,
    /// Final agent conclusions captured at decision time.
    #[serde(default)]
    pub agent_conclusions: Vec<String>,
    /// Deduplicated files cited by the selected messages and approved L0 packets.
    #[serde(default)]
    pub referenced_files: Vec<String>,
    #[serde(default)]
    pub version: u32,
    // Increments on changes to reviewable terms, independently of the published version.
    #[serde(default)]
    pub draft_revision: u32,
    // Group-local message range last reviewed with this draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub discussion_review: Option<DiscussionReview>,
    #[serde(default)]
    pub status: DecisionStatus,
    #[serde(default)]
    pub rejected_options: Vec<RejectedOption>,
    #[serde(default)]
    pub agent_actions: Vec<AgentActionItem>,
    #[serde(default)]
    pub source_checkpoint_id: Option<CheckpointId>,
    #[serde(default)]
    pub evidence_refs: Vec<EvidenceId>,
    #[serde(default)]
    pub evidences: Vec<EvidenceRecord>,
    #[serde(default)]
    pub ai_provenance: Option<AiProvenance>,
    #[serde(default)]
    pub supersedes_decision_id: Option<DecisionId>,
    #[serde(default)]
    pub required_approver_user_ids: Vec<UserId>,
    #[serde(default)]
    pub approved_by_user_ids: Vec<UserId>,
    #[serde(default)]
    pub confirmed_by_user_id: Option<UserId>,
    #[serde(default)]
    pub confirmed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub emergency_override: bool,
    #[serde(default)]
    pub emergency_reason: Option<String>,
    #[serde(default)]
    pub verification_status: VerificationStatus,
    pub created_at: DateTime<Utc>,
    pub acks: Vec<DecisionAck>,
}
