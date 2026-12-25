use std::collections::HashMap;
use std::sync::Arc;

use chrono::Utc;
use tokio::sync::RwLock;
use veon_protocol::{DeviceId, RoomId, RoomMode, RoomState, RoomSummary, UserId};

use crate::actor::handle::RoomActorHandle;
use crate::actor::runtime::RoomActor;

#[derive(Clone, Default)]
pub struct RoomRegistry {
    rooms: Arc<RwLock<HashMap<RoomId, RoomActorHandle>>>,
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

    pub async fn device_disconnected(&self, device_id: DeviceId) {
        let handles: Vec<_> = self.rooms.read().await.values().cloned().collect();
        for handle in handles {
            handle.device_disconnected(device_id).await;
        }
    }
}
