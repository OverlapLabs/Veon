mod checkpoint;
mod deterministic;
mod isolated_codex;
mod roadmap;
mod runner;
mod sources;

pub use deterministic::DeterministicLocalSynthesizer;
pub use runner::LocalRunnerSynthesizer;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use veon_protocol::{
    AgentActionItem, AiProvenance, CheckpointId, CheckpointKind, ContextPacket, DecisionKind,
    DecisionRecord, MessageId, ParticipantSummary, ProjectSnapshot, RejectedOption, RoadmapPatchOp,
    RoomMessage,
};

use crate::error::BridgeError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DecisionSynthesisInput {
    pub room_title: String,
    pub source_checkpoint_id: Option<CheckpointId>,
    pub messages: Vec<RoomMessage>,
    pub participants: Vec<ParticipantSummary>,
    pub contexts: Vec<ContextPacket>,
    #[serde(default)]
    pub anchor_message_ids: Vec<MessageId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SynthesizedDecisionDraft {
    pub title: String,
    pub content: String,
    pub decision_kind: DecisionKind,
    pub source_message_ids: Vec<MessageId>,
    pub referenced_files: Vec<String>,
    pub rejected_options: Vec<RejectedOption>,
    pub agent_actions: Vec<AgentActionItem>,
    pub ai_provenance: AiProvenance,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointSynthesisInput {
    pub kind: CheckpointKind,
    pub source_checkpoint_id: Option<CheckpointId>,
    pub messages: Vec<RoomMessage>,
    pub participants: Vec<ParticipantSummary>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SynthesizedCheckpoint {
    #[serde(default)]
    pub clipped_seqs: Vec<i64>,
    pub kind: CheckpointKind,
    pub title: String,
    pub summary: String,
    pub source_message_ids: Vec<MessageId>,
    pub ai_provenance: AiProvenance,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoadmapSynthesisInput {
    pub decision: DecisionRecord,
    pub project_snapshot: ProjectSnapshot,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SynthesizedRoadmapPatch {
    pub operations: Vec<RoadmapPatchOp>,
    pub ai_provenance: AiProvenance,
}

/// Local-first synthesis contract keeping `veon-server` completely decoupled from LLM vendors.
#[async_trait]
pub trait Synthesizer: Send + Sync {
    async fn synthesize_decision_draft(
        &self,
        input: &DecisionSynthesisInput,
    ) -> Result<SynthesizedDecisionDraft, BridgeError>;

    async fn synthesize_checkpoint_summary(
        &self,
        input: &CheckpointSynthesisInput,
    ) -> Result<SynthesizedCheckpoint, BridgeError>;

    async fn synthesize_roadmap_patch(
        &self,
        input: &RoadmapSynthesisInput,
    ) -> Result<SynthesizedRoadmapPatch, BridgeError>;
}
