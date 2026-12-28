use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{DecisionId, DecisionStatus, MessageId, MessageKind, RoomId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSearchRequest {
    pub query: String,
    #[serde(default)]
    pub decisions_only: bool,
    pub before: Option<RoomSearchCursor>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSearchCursor {
    pub created_at: DateTime<Utc>,
    pub message_id: MessageId,
}

/// A short excerpt only. Fetch the original from its room before using it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSearchHit {
    pub room_id: RoomId,
    pub position: RoomSearchCursor,
    #[ts(type = "number")]
    pub seq: i64,
    pub kind: MessageKind,
    pub excerpt: String,
    pub decision_id: Option<DecisionId>,
    pub decision_status: Option<DecisionStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomSearchPage {
    pub hits: Vec<RoomSearchHit>,
    pub next: Option<RoomSearchCursor>,
}
