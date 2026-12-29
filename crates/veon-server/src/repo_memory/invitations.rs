use async_trait::async_trait;
use chrono::{DateTime, Utc};
use veon_protocol::{
    CallState, DirectoryPerson, OrchestratorError, ParticipantKind, RoomId, RoomInvitation,
    RoomInvitationId, RoomState, UserId,
};

use super::InMemoryRoomRepository;
use crate::error::ServerError;
use crate::repo::InvitationRepository;

pub(super) fn cancel_for_archive(rows: &mut Vec<RoomInvitation>, room: RoomId) {
    rows.retain_mut(|i| {
        if i.room_id != room || !i.state.is_active_incoming() {
            return true;
        }
        if i.opening_brief.is_none() {
            return false;
        }
        i.state = CallState::Cancelled;
        i.updated_at = Some(Utc::now());
        true
    });
}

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
        let now = Utc::now();
        if let Some(existing) = pending.iter_mut().find(|i| {
            i.room_id == candidate.room_id
                && i.sender_id == candidate.sender_id
                && i.recipient_id == candidate.recipient_id
                && i.state.is_active_incoming()
        }) {
            if existing.expires_at > now {
                return Ok(existing.clone());
            }
            existing.state = CallState::Expired;
        }
        pending.push(candidate.clone());
        Ok(candidate)
    }

    async fn invitations(&self, user: UserId) -> Result<Vec<RoomInvitation>, ServerError> {
        let rooms = self.rooms.read().await;
        let pending = self.invitations.read().await;
        let now = Utc::now();
        Ok(pending
            .iter()
            .rev()
            .filter(|i| {
                (i.sender_id == user || i.recipient_id == user)
                    && i.state.is_active_incoming()
                    && i.expires_at > now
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

    async fn find_invitation(
        &self,
        id: RoomInvitationId,
    ) -> Result<Option<RoomInvitation>, ServerError> {
        Ok(self
            .invitations
            .read()
            .await
            .iter()
            .find(|i| i.id == id)
            .cloned())
    }

    async fn list_recent_calls(
        &self,
        user: UserId,
        room: Option<RoomId>,
    ) -> Result<Vec<RoomInvitation>, ServerError> {
        let mut calls: Vec<_> = self
            .invitations
            .read()
            .await
            .iter()
            .filter(|i| {
                room.is_none_or(|id| id == i.room_id)
                    && (i.sender_id == user || i.recipient_id == user)
            })
            .cloned()
            .collect();
        calls.sort_by(|a, b| {
            let ta = a.updated_at.unwrap_or(a.expires_at);
            let tb = b.updated_at.unwrap_or(b.expires_at);
            tb.cmp(&ta).then_with(|| b.id.cmp(&a.id))
        });
        calls.truncate(30);
        Ok(calls)
    }

    async fn update_invitation_state(
        &self,
        id: RoomInvitationId,
        state: CallState,
        decline_note: Option<String>,
    ) -> Result<Option<RoomInvitation>, ServerError> {
        let mut list = self.invitations.write().await;
        let Some(item) = list.iter_mut().find(|i| i.id == id) else {
            return Ok(None);
        };
        item.state = state;
        if decline_note.is_some() {
            item.decline_note = decline_note;
        }
        // Snoozing must not reorder calls for the sender or disclose when the recipient opened one.
        if state != CallState::Waiting {
            item.updated_at = Some(Utc::now());
        }
        Ok(Some(item.clone()))
    }

    async fn recent_cooldown(
        &self,
        sender: UserId,
        recipient: UserId,
        since: DateTime<Utc>,
    ) -> Result<Option<DateTime<Utc>>, ServerError> {
        Ok(self
            .invitations
            .read()
            .await
            .iter()
            .filter(|i| {
                i.sender_id == sender
                    && i.recipient_id == recipient
                    && i.opening_brief.is_some()
                    && i.state == CallState::Declined
            })
            .filter_map(|i| i.updated_at)
            .filter(|ts| *ts >= since)
            .max())
    }

    async fn list_directory_people(
        &self,
        requester: UserId,
        query: &str,
    ) -> Result<Vec<DirectoryPerson>, ServerError> {
        let needle = query.trim().to_lowercase();
        let mut people: Vec<_> = self
            .users
            .read()
            .await
            .values()
            .filter(|u| u.user_id != requester)
            .filter(|u| {
                needle.is_empty()
                    || u.handle.to_lowercase().contains(&needle)
                    || u.display_name.to_lowercase().contains(&needle)
            })
            .map(|u| DirectoryPerson {
                user_id: u.user_id,
                handle: u.handle.clone(),
                display_name: u.display_name.clone(),
                online: false,
            })
            .collect();
        people.sort_by_key(|p| {
            (
                p.handle.to_lowercase() != needle,
                p.display_name.to_lowercase() != needle,
                p.display_name.clone(),
                p.handle.clone(),
            )
        });
        people.truncate(50);
        Ok(people)
    }

    async fn find_directory_person(
        &self,
        user_id: UserId,
    ) -> Result<Option<DirectoryPerson>, ServerError> {
        Ok(self
            .users
            .read()
            .await
            .get(&user_id)
            .map(|u| DirectoryPerson {
                user_id: u.user_id,
                handle: u.handle.clone(),
                display_name: u.display_name.clone(),
                online: false,
            }))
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
                    && i.state.is_active_incoming()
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
        let mut pending = self.invitations.write().await;
        if let Some(invite) = pending.iter_mut().find(|i| {
            i.id == id
                && (i.sender_id == user || i.recipient_id == user)
                && i.state.is_active_incoming()
        }) {
            invite.state = if invite.sender_id == user {
                CallState::Cancelled
            } else {
                CallState::Declined
            };
            invite.updated_at = Some(Utc::now());
        }
        Ok(())
    }
}
