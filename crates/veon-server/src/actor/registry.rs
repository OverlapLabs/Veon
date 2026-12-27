use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use chrono::{Duration, Utc};
use tokio::sync::RwLock;
use uuid::Uuid;
pub use veon_protocol::RoomInvite;
use veon_protocol::{DeviceId, RoomId, RoomMode, RoomState, RoomSummary, UserId};

use crate::actor::handle::RoomActorHandle;
use crate::actor::runtime::RoomActor;
use crate::config::DEFAULT_TURN_LEASE_SECONDS;
use crate::error::ServerError;
use crate::repo::{InMemoryRoomRepository, RoomRepository};

pub const DEFAULT_INVITE_TTL_SECONDS: i64 = 86_400;
pub const MIN_INVITE_TTL_SECONDS: i64 = 60;
pub const MAX_INVITE_TTL_SECONDS: i64 = 604_800;

#[derive(Clone)]
pub struct RoomRegistry {
    rooms: Arc<RwLock<HashMap<RoomId, RoomActorHandle>>>,
    invites: Arc<RwLock<HashMap<String, RoomInvite>>>,
    bridge_connections: Arc<Mutex<HashMap<DeviceId, usize>>>,
    repo: Arc<dyn RoomRepository>,
    turn_lease: StdDuration,
}

impl Default for RoomRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl RoomRegistry {
    pub fn new() -> Self {
        Self::with_repository(Arc::new(InMemoryRoomRepository::new()))
    }

    pub fn with_repository(repo: Arc<dyn RoomRepository>) -> Self {
        Self {
            rooms: Arc::new(RwLock::new(HashMap::new())),
            invites: Arc::new(RwLock::new(HashMap::new())),
            bridge_connections: Arc::new(Mutex::new(HashMap::new())),
            repo,
            turn_lease: StdDuration::from_secs(DEFAULT_TURN_LEASE_SECONDS),
        }
    }

    pub fn with_turn_lease(mut self, turn_lease: StdDuration) -> Self {
        self.turn_lease = turn_lease.max(StdDuration::from_millis(10));
        self
    }

    pub fn repository(&self) -> &Arc<dyn RoomRepository> {
        &self.repo
    }

    pub async fn create_room(
        &self,
        title: String,
        mode: RoomMode,
        default_turn_limit: u8,
        created_by: UserId,
    ) -> Result<RoomActorHandle, ServerError> {
        let now = Utc::now();
        let summary = RoomSummary {
            id: RoomId::new(),
            title,
            mode,
            state: RoomState::Idle,
            default_turn_limit: default_turn_limit.clamp(1, 20),
            created_by,
            dri_user_id: Some(created_by),
            governance_policy: veon_protocol::RoomGovernancePolicy::default(),
            project_id: None,
            work_item_id: None,
            created_at: now,
            updated_at: now,
        };
        self.repo.save_room(&summary).await?;
        let handle = RoomActor::spawn(summary, Arc::clone(&self.repo), self.turn_lease);
        self.rooms
            .write()
            .await
            .insert(handle.room_id(), handle.clone());
        Ok(handle)
    }

    pub(crate) async fn loaded_room(&self, room_id: RoomId) -> Option<RoomActorHandle> {
        self.rooms.read().await.get(&room_id).cloned()
    }

    pub async fn get_room(&self, room_id: RoomId) -> Result<Option<RoomActorHandle>, ServerError> {
        if let Some(handle) = self.loaded_room(room_id).await {
            return Ok(Some(handle));
        }

        let Some(snapshot) = self.repo.load_room(room_id).await? else {
            return Ok(None);
        };

        let mut guard = self.rooms.write().await;
        if let Some(existing) = guard.get(&room_id).cloned() {
            return Ok(Some(existing));
        }
        let handle =
            RoomActor::spawn_from_snapshot(snapshot, Arc::clone(&self.repo), self.turn_lease);
        guard.insert(room_id, handle.clone());
        Ok(Some(handle))
    }

    pub async fn list_room_ids(&self) -> Vec<RoomId> {
        self.rooms.read().await.keys().copied().collect()
    }

    pub async fn list_rooms_for_user(
        &self,
        user_id: UserId,
    ) -> Result<Vec<RoomSummary>, ServerError> {
        self.repo.list_rooms_for_user(user_id).await
    }

    pub async fn invalidate_room_invites(&self, room_id: RoomId) {
        self.invites
            .write()
            .await
            .retain(|_, existing| existing.room_id != room_id);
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
        self.repo.save_invite(&invite).await?;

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

        let cached = self.invites.read().await.get(token).cloned();
        let invite = if let Some(found) = cached {
            found
        } else {
            let loaded = self
                .repo
                .find_invite(token)
                .await?
                .ok_or_else(|| ServerError::NotFound("invite token not found".to_owned()))?;
            self.invites
                .write()
                .await
                .insert(loaded.invite_token.clone(), loaded.clone());
            loaded
        };

        if invite.expires_at <= Utc::now() {
            return Err(ServerError::Forbidden(
                "invite token has expired".to_owned(),
            ));
        }

        Ok(invite)
    }

    pub fn register_bridge_connection(&self, device_id: DeviceId) {
        if let Ok(mut guard) = self.bridge_connections.lock() {
            let count = guard.entry(device_id).or_insert(0);
            *count = count.saturating_add(1);
        }
    }

    pub async fn unregister_bridge_connection(&self, device_id: DeviceId) {
        let should_disconnect = if let Ok(mut guard) = self.bridge_connections.lock() {
            if let Some(count) = guard.get_mut(&device_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    guard.remove(&device_id);
                    true
                } else {
                    false
                }
            } else {
                true
            }
        } else {
            true
        };

        if should_disconnect {
            self.device_disconnected(device_id).await;
        }
    }

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let handles: Vec<_> = self.rooms.read().await.values().cloned().collect();
        for handle in handles {
            handle.device_disconnected(device_id).await;
        }
    }
}
