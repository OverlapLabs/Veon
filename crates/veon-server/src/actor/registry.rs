use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use chrono::{Duration, Utc};
use tokio::sync::RwLock;
use uuid::Uuid;
pub use veon_protocol::RoomInvite;
use veon_protocol::{
    CallStateChangedPayload, DeviceId, RoomId, RoomMode, RoomState, RoomSummary, UserId,
};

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
    pub(crate) membership: Arc<tokio::sync::Mutex<()>>,
    pub(crate) invitation_changes: tokio::sync::broadcast::Sender<UserId>,
    pub(crate) call_events: tokio::sync::broadcast::Sender<(UserId, CallStateChangedPayload)>,
    rooms: Arc<RwLock<HashMap<RoomId, RoomActorHandle>>>,
    // Link changes may touch two rooms and two projects. Serialize these
    // infrequent changes across handlers, leaving chat and project reads free.
    pub(crate) link_changes: Arc<tokio::sync::Mutex<()>>,
    bridge_connections: Arc<Mutex<HashMap<DeviceId, usize>>>,
    online_users: Arc<Mutex<HashMap<UserId, usize>>>,
    repo: Arc<dyn RoomRepository>,
    turn_lease: StdDuration,
    allow_directory_lookup: bool,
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
            membership: Arc::new(tokio::sync::Mutex::new(())),
            invitation_changes: tokio::sync::broadcast::channel(128).0,
            call_events: tokio::sync::broadcast::channel(128).0,
            rooms: Arc::new(RwLock::new(HashMap::new())),
            link_changes: Arc::new(tokio::sync::Mutex::new(())),
            bridge_connections: Arc::new(Mutex::new(HashMap::new())),
            online_users: Arc::new(Mutex::new(HashMap::new())),
            repo,
            turn_lease: StdDuration::from_secs(DEFAULT_TURN_LEASE_SECONDS),
            allow_directory_lookup: true,
        }
    }

    pub const fn with_directory_lookup(mut self, allow: bool) -> Self {
        self.allow_directory_lookup = allow;
        self
    }

    pub const fn allow_directory_lookup(&self) -> bool {
        self.allow_directory_lookup
    }

    pub fn with_turn_lease(mut self, turn_lease: StdDuration) -> Self {
        self.turn_lease = turn_lease.max(StdDuration::from_millis(10));
        self
    }

    pub fn repository(&self) -> &Arc<dyn RoomRepository> {
        &self.repo
    }

    pub(crate) fn new_summary(
        title: String,
        mode: RoomMode,
        default_turn_limit: u8,
        created_by: UserId,
    ) -> RoomSummary {
        let now = Utc::now();
        RoomSummary {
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
        }
    }

    pub async fn create_room(
        &self,
        title: String,
        mode: RoomMode,
        default_turn_limit: u8,
        created_by: UserId,
    ) -> Result<RoomActorHandle, ServerError> {
        let summary = Self::new_summary(title, mode, default_turn_limit, created_by);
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

    pub async fn create_invite(
        &self,
        room_id: RoomId,
        ttl_seconds: Option<i64>,
    ) -> Result<RoomInvite, ServerError> {
        self.issue_invite(room_id, ttl_seconds, false).await
    }

    pub(crate) async fn issue_invite(
        &self,
        room_id: RoomId,
        ttl_seconds: Option<i64>,
        reuse_active: bool,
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
        self.repo.issue_invite(&invite, reuse_active).await
    }

    pub async fn resolve_invite(&self, invite_token: &str) -> Result<RoomInvite, ServerError> {
        let token = invite_token.trim();
        if token.is_empty() {
            return Err(ServerError::InvalidPayload(
                "invite_token cannot be empty".to_owned(),
            ));
        }

        let invite = self
            .repo
            .find_invite(token)
            .await?
            .ok_or_else(|| ServerError::NotFound("invite token not found".to_owned()))?;

        if invite.expires_at <= Utc::now() {
            return Err(ServerError::Forbidden(
                "invite token has expired".to_owned(),
            ));
        }

        Ok(invite)
    }

    pub fn register_user_connection(&self, user_id: UserId) {
        if let Ok(mut guard) = self.online_users.lock() {
            let count = guard.entry(user_id).or_insert(0);
            *count = count.saturating_add(1);
        }
    }

    pub fn unregister_user_connection(&self, user_id: UserId) {
        if let Ok(mut guard) = self.online_users.lock()
            && let Some(count) = guard.get_mut(&user_id)
        {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.remove(&user_id);
            }
        }
    }

    pub fn is_user_online(&self, user_id: UserId) -> bool {
        self.online_users
            .lock()
            .is_ok_and(|guard| guard.get(&user_id).copied().unwrap_or(0) > 0)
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
