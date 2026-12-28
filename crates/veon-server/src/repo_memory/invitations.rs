use async_trait::async_trait;
use chrono::Utc;
use veon_protocol::{
    OrchestratorError, ParticipantKind, RoomId, RoomInvitation, RoomInvitationId, RoomState, UserId,
};

use super::InMemoryRoomRepository;
use crate::error::ServerError;
use crate::repo::InvitationRepository;

#[async_trait]
impl InvitationRepository for InMemoryRoomRepository {
    async fn invite_teammate(
        &self,
        candidate: RoomInvitation,
    ) -> Result<RoomInvitation, ServerError> {
        let rooms = self.rooms.read().await;
        if rooms
            .get(&candidate.room_id)
            .is_none_or(|s| s.room.state == RoomState::Archived)
        {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let mut pending = self.invitations.write().await;
        pending.retain(|i| i.expires_at > Utc::now());
        if let Some(existing) = pending.iter().find(|i| {
            i.room_id == candidate.room_id
                && i.sender_id == candidate.sender_id
                && i.recipient_id == candidate.recipient_id
        }) {
            return Ok(existing.clone());
        }
        pending.push(candidate.clone());
        Ok(candidate)
    }

    async fn invitations(&self, user: UserId) -> Result<Vec<RoomInvitation>, ServerError> {
        let rooms = self.rooms.read().await;
        let pending = self.invitations.read().await;
        Ok(pending
            .iter()
            .rev()
            .filter(|i| {
                (i.sender_id == user || i.recipient_id == user)
                    && i.expires_at > Utc::now()
                    && rooms.get(&i.room_id).is_some_and(|s| {
                        s.room.state != RoomState::Archived
                            && !s.participants.iter().any(|p| {
                                p.kind == ParticipantKind::Human
                                    && p.owner_user_id == i.recipient_id
                            })
                    })
            })
            .cloned()
            .collect())
    }

    async fn invitation_audience(
        &self,
        room: RoomId,
        recipient: Option<UserId>,
    ) -> Result<std::collections::HashSet<UserId>, ServerError> {
        let rooms = self.rooms.read().await;
        let Some(snapshot) = rooms.get(&room) else {
            return Ok(std::collections::HashSet::new());
        };
        let now = Utc::now();
        Ok(self
            .invitations
            .read()
            .await
            .iter()
            .filter(|i| {
                i.room_id == room
                    && i.expires_at > now
                    && recipient.is_none_or(|id| id == i.recipient_id)
                    && !snapshot.participants.iter().any(|p| {
                        p.kind == ParticipantKind::Human && p.owner_user_id == i.recipient_id
                    })
            })
            .flat_map(|i| [i.sender_id, i.recipient_id])
            .collect())
    }

    async fn dismiss_invitation(
        &self,
        id: RoomInvitationId,
        user: UserId,
    ) -> Result<(), ServerError> {
        self.invitations
            .write()
            .await
            .retain(|i| i.id != id || (i.sender_id != user && i.recipient_id != user));
        Ok(())
    }
}
