use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{DecisionId, DeviceId, ParticipantId, RoomId, TurnRunId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AgentQueueState {
    Queued,
    Deferred,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct QueuedAgentTurn {
    pub participant_id: ParticipantId,
    pub state: AgentQueueState,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub trigger_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnActivityEntry {
    pub status_text: String,
    #[serde(default)]
    pub active_file: Option<String>,
    pub timestamp: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnContextPacketRef {
    pub participant_id: ParticipantId,
    pub display_name: String,
    pub version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnDecisionRef {
    pub decision_id: DecisionId,
    pub title: String,
    pub version: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnContextSummary {
    #[serde(default)]
    pub contexts: Vec<TurnContextPacketRef>,
    #[serde(default)]
    pub decisions: Vec<TurnDecisionRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub checkpoint_round: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ActiveTurnSnapshot {
    pub turn: TurnRun,
    pub status_text: String,
    pub active_file: Option<String>,
    #[serde(default)]
    pub activity_log: Vec<TurnActivityEntry>,
    pub partial_content: String,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub trigger_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn_context: Option<TurnContextSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnRunStatus {
    Queued,
    Streaming,
    Done,
    Aborted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnAbortReason {
    HumanInterrupt,
    ManualStop,
    LeaseExpired,
    DeviceDisconnected,
    PolicyBlocked,
    BridgeError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnRun {
    pub id: TurnRunId,
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub device_id: DeviceId,
    pub round_index: u8,
    pub round_limit: u8,
    pub status: TurnRunStatus,
    pub abort_reason: Option<TurnAbortReason>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}
