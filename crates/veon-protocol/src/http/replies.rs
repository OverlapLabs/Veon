use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::domain::AdapterKind;
use crate::ids::{ParticipantId, UserId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallAudiencePerson {
    pub user_id: UserId,
    pub display_name: String,
    pub pending: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallAudienceAgent {
    pub participant_id: ParticipantId,
    pub display_name: String,
    pub owner_user_id: UserId,
}

/// Public identities only. Never expose room history or session bindings to an invitee.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CallAudience {
    pub people: Vec<CallAudiencePerson>,
    pub agents: Vec<CallAudienceAgent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReviewedReplyRequest {
    pub audience: CallAudience,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter_kind: Option<AdapterKind>,
    #[serde(default)]
    #[ts(type = "number | null", optional)]
    pub reply_to_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub check_with: Option<[ParticipantId; 2]>,
}
