use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::ParticipantKind;
use crate::http::{PublishContextRequest, RoomInvitation, UpsertParticipantRequest};
use crate::ids::{DecisionId, RoomCreationId, RoomId, RoomInvitationId, UserId};
use crate::ws::RoomSnapshotPayload;

/// Same-server teammate visible in the lightweight people directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DirectoryPerson {
    pub user_id: UserId,
    pub handle: String,
    pub display_name: String,
    pub online: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DirectoryPeopleResponse {
    pub people: Vec<DirectoryPerson>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CallState {
    #[default]
    Ringing,
    Joined,
    Waiting,
    Forwarded,
    Declined,
    Cancelled,
    Expired,
}

impl CallState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ringing => "ringing",
            Self::Joined => "joined",
            Self::Waiting => "waiting",
            Self::Forwarded => "forwarded",
            Self::Declined => "declined",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
        }
    }

    pub const fn is_active_incoming(self) -> bool {
        matches!(self, Self::Ringing | Self::Waiting)
    }
}

/// Structured, locally scrubbed opening brief attached to a call and seq=1 opening card.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallOpeningBrief {
    pub question: String,
    #[serde(default)]
    pub evidence: Vec<String>,
    #[serde(default)]
    pub ask: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateCallRequest {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub creation_id: Option<RoomCreationId>,
    pub recipient_id: UserId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub additional_recipients: Option<Vec<UserId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_agent_label: Option<String>,
    pub opening_brief: CallOpeningBrief,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_agent: Option<UpsertParticipantRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sender_context: Option<PublishContextRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateCallResponse {
    pub room: RoomSnapshotPayload,
    pub call: RoomInvitation,
    #[serde(default)]
    pub invitations: Vec<RoomInvitation>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AnswerCallRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub attach_agent: Option<UpsertParticipantRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub initial_context: Option<PublishContextRequest>,
    #[serde(default)]
    pub auto_opening_reply: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DeclineCallRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallOutcomeDecision {
    pub decision_id: DecisionId,
    pub version: u32,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub rejected_options: Vec<String>,
    #[serde(default)]
    pub my_next_steps: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallReply {
    #[ts(type = "number")]
    pub seq: i64,
    pub author: String,
    pub kind: ParticipantKind,
    pub owner_user_id: UserId,
    pub content: String,
    #[ts(type = "number | null")]
    pub reply_to_seq: Option<i64>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MessagePosition {
    pub room_id: RoomId,
    #[ts(type = "number")]
    pub seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct MessageSource {
    pub room_id: RoomId,
    pub message: CallReply,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallOutcomeResponse {
    pub call_id: RoomInvitationId,
    pub room_id: RoomId,
    pub room_title: String,
    pub state: CallState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub decline_note: Option<String>,
    pub opening_question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub latest_decision: Option<CallOutcomeDecision>,
    #[serde(default)]
    pub recent_facts: Vec<String>,
    // Attributed discussion, not approved decisions. Retrieve source by room and seq.
    #[serde(default)]
    pub replies: Vec<CallReply>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallStateChangedPayload {
    pub call_id: RoomInvitationId,
    pub room_id: RoomId,
    pub state: CallState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::{WsEnvelope, WsEvent};

    #[test]
    fn legacy_room_invitation_decodes_with_ringing_default() -> Result<(), serde_json::Error> {
        let id = RoomInvitationId::new();
        let room_id = RoomId::new();
        let sender_id = UserId::new();
        let recipient_id = UserId::new();
        let raw = serde_json::json!({
            "id": id,
            "room_id": room_id,
            "room_title": "分页末页",
            "sender_id": sender_id,
            "sender_name": "林夕",
            "recipient_id": recipient_id,
            "expires_at": "2026-12-29T12:00:00Z"
        });
        let parsed: RoomInvitation = serde_json::from_value(raw)?;
        assert_eq!(parsed.state, CallState::Ringing);
        assert!(parsed.opening_brief.is_none());
        assert!(parsed.sender_agent_label.is_none());
        Ok(())
    }

    #[test]
    fn call_state_changed_envelope_roundtrips() -> Result<(), serde_json::Error> {
        let payload = CallStateChangedPayload {
            call_id: RoomInvitationId::new(),
            room_id: RoomId::new(),
            state: CallState::Joined,
            note: Some("周明已带 Claude Code 接入".to_owned()),
        };
        let env = WsEnvelope::new(WsEvent::CallStateChanged(payload));
        let json = serde_json::to_string(&env)?;
        assert!(json.contains("\"type\":\"call_state_changed\""));
        let back: WsEnvelope = serde_json::from_str(&json)?;
        assert_eq!(back, env);
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RoomOutcomeResponse {
    pub room_id: RoomId,
    pub room_title: String,
    pub room_state: crate::RoomState,
    pub opening: Option<String>,
    pub audience: crate::CallAudience,
    // Only invitations sent or received by the signed-in member.
    pub invitations: Vec<RoomInvitation>,
    pub latest_decision: Option<CallOutcomeDecision>,
    pub replies: Vec<CallReply>,
    pub updated_at: DateTime<Utc>,
}
