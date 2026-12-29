//! Wire types used only by the authenticated local desktop bridge.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{CallState, RoomId, RoomInvitation, RoomInvitationId, UserId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DesktopDispatch {
    #[serde(flatten)]
    #[ts(flatten)]
    pub created: crate::CreateCallResponse,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcFindPeopleRequest {
    #[serde(default)]
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcPerson {
    pub user_id: UserId,
    pub handle: String,
    pub display_name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcFindPeopleResponse {
    pub people: Vec<IpcPerson>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcStageCallRequest {
    pub to: String,
    #[serde(default)]
    pub also: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recipient_id: Option<UserId>,
    pub title: String,
    pub question: String,
    #[serde(default)]
    pub evidence: Vec<String>,
    #[serde(default)]
    pub ask: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcInvitationReceipt {
    pub call_id: RoomInvitationId,
    pub recipient_id: UserId,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcStageCallResponse {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub invitations: Option<Vec<IpcInvitationReceipt>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub call_id: Option<RoomInvitationId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room_id: Option<RoomId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state: Option<CallState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "number", optional)]
    pub message_seq: Option<i64>,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcCallOutcomeRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub call_id: Option<RoomInvitationId>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcCallStatusResponse {
    pub outgoing: Vec<RoomInvitation>,
    pub incoming: Vec<RoomInvitation>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct IpcRoomTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room_id: Option<RoomId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case")]
#[ts(export)]
pub enum IpcReviewRequest {
    Invite {
        target: IpcRoomTarget,
        to: String,
        question: Option<String>,
        #[ts(type = "number | null")]
        source_seq: Option<i64>,
    },
    Continue {
        target: IpcRoomTarget,
        content: String,
        #[ts(type = "number | null")]
        source_seq: Option<i64>,
    },
    Reply {
        call_id: RoomInvitationId,
        content: String,
        session_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case")]
#[ts(export)]
pub enum DesktopReview {
    Invite {
        room: Box<crate::RoomSummary>,
        source: Option<Box<crate::RoomMessage>>,
        to: String,
        question: Option<String>,
    },
    Continue {
        room: Box<crate::RoomSummary>,
        source: Option<Box<crate::RoomMessage>>,
        content: String,
    },
    Reply {
        invitation: Box<RoomInvitation>,
        content: String,
    },
    New {
        request: Box<IpcStageCallRequest>,
        recommended_session_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StagedCallEventPayload {
    pub stage_id: String,
    pub user_id: UserId,
    pub server_url: String,
    pub expires_at: chrono::DateTime<chrono::Utc>,
    pub review: DesktopReview,
}
