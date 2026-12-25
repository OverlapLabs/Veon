use std::collections::HashMap;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use uuid::Uuid;
use veon_protocol::{DeviceId, RoomId, RoomMode, RoomState, RoomSummary, UserId};

use crate::actor::handle::RoomActorHandle;
use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

pub const DEFAULT_INVITE_TTL_SECONDS: i64 = 86_400;
pub const MIN_INVITE_TTL_SECONDS: i64 = 60;
pub const MAX_INVITE_TTL_SECONDS: i64 = 604_800;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomInvite {
    pub room_id: RoomId,
    pub invite_token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Clone, Default)]
pub struct RoomRegistry {
    rooms: Arc<RwLock<HashMap<RoomId, RoomActorHandle>>>,
    invites: Arc<RwLock<HashMap<String, RoomInvite>>>,
}

impl RoomRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn create_room(
        &self,
        title: String,
        mode: RoomMode,
        default_turn_limit: u8,
        created_by: UserId,
    ) -> RoomActorHandle {
        let now = Utc::now();
        let summary = RoomSummary {
            id: RoomId::new(),
            title,
            mode,
            state: RoomState::Idle,
            default_turn_limit: default_turn_limit.max(1),
            created_by,
            created_at: now,
            updated_at: now,
        };
        let handle = RoomActor::spawn(summary);
        self.rooms
            .write()
            .await
            .insert(handle.room_id(), handle.clone());
        handle
    }

    pub async fn get_room(&self, room_id: RoomId) -> Option<RoomActorHandle> {
        self.rooms.read().await.get(&room_id).cloned()
    }

    pub async fn list_room_ids(&self) -> Vec<RoomId> {
        self.rooms.read().await.keys().copied().collect()
    }

    pub async fn create_invite(
        &self,
        room_id: RoomId,
        ttl_seconds: Option<i64>,
    ) -> Result<RoomInvite, ServerError> {
        let ttl = ttl_seconds.unwrap_or(DEFAULT_INVITE_TTL_SECONDS);
        if !(MIN_INVITE_TTL_SECONDS..=MAX_INVITE_TTL_SECONDS).contains(&ttl) {
            return Err(ServerError::InvalidPayload(format!(
                "ttl_seconds must be between {MIN_INVITE_TTL_SECONDS} and {MAX_INVITE_TTL_SECONDS}"
            )));
        }

        let invite = RoomInvite {
            room_id,
            invite_token: format!("inv_{}", Uuid::now_v7().simple()),
            expires_at: Utc::now() + Duration::seconds(ttl),
        };
        let mut guard = self.invites.write().await;
        guard.retain(|_, existing| existing.room_id != room_id);
        guard.insert(invite.invite_token.clone(), invite.clone());
        Ok(invite)
    }

    pub async fn resolve_invite(&self, invite_token: &str) -> Result<RoomInvite, ServerError> {
        let token = invite_token.trim();
        if token.is_empty() {
            return Err(ServerError::InvalidPayload(
                "invite_token cannot be empty".to_owned(),
            ));
        }

        let invite = self
            .invites
            .read()
            .await
            .get(token)
            .cloned()
            .ok_or_else(|| ServerError::NotFound("invite token not found".to_owned()))?;

        if invite.expires_at <= Utc::now() {
            return Err(ServerError::Forbidden(
                "invite token has expired".to_owned(),
            ));
        }

        Ok(invite)
    }

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let handles: Vec<_> = self.rooms.read().await.values().cloned().collect();
        for handle in handles {
            handle.device_disconnected(device_id).await;
        }
    }
}
