use async_trait::async_trait;
use veon_protocol::{
    ContextPacket, ParticipantSummary, RoomId, RoomInvitation, RoomInvitationId, RoomMessage,
};

use super::DiscussionCreation;
use crate::error::ServerError;

pub struct CallCreation<'a> {
    pub discussion: DiscussionCreation<'a>,
    pub agent: Option<&'a ParticipantSummary>,
    pub context: Option<&'a ContextPacket>,
    pub messages: &'a [RoomMessage],
    pub invitations: &'a [RoomInvitation],
    pub digest: [u8; 32],
}

#[derive(Clone)]
pub struct CallReceipt {
    pub digest: Vec<u8>,
    pub invitations: Vec<RoomInvitationId>,
}

impl CallCreation<'_> {
    pub(crate) fn receipt(&self) -> CallReceipt {
        CallReceipt {
            digest: self.digest.to_vec(),
            invitations: self.invitations.iter().map(|i| i.id).collect(),
        }
    }
}

#[async_trait]
pub trait CallRepository: Send + Sync {
    /// Insert every part of a new call, or return the previous room for this sender's key.
    async fn create_call(&self, change: CallCreation<'_>) -> Result<RoomId, ServerError>;
    async fn call_receipt(&self, room: RoomId) -> Result<Option<CallReceipt>, ServerError>;
}
