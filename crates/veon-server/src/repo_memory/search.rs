use async_trait::async_trait;
use std::collections::HashMap;
use veon_protocol::{
    DecisionStatus, MessageKind, ParticipantKind, ParticipantStatus, RoomSearchCursor,
    RoomSearchHit, RoomSearchPage, RoomSearchRequest, UserId,
};

use super::InMemoryRoomRepository;
use crate::error::ServerError;
use crate::repo::RoomSearchRepository;
use crate::repo::search::{PAGE_SIZE, excerpt, page};

#[async_trait]
impl RoomSearchRepository for InMemoryRoomRepository {
    async fn search_history(
        &self,
        user: UserId,
        request: &RoomSearchRequest,
    ) -> Result<RoomSearchPage, ServerError> {
        let query = request.query.to_lowercase();
        let mut hits = Vec::new();
        for room in self.rooms.read().await.values() {
            if !room.participants.iter().any(|p| {
                p.kind == ParticipantKind::Human
                    && p.owner_user_id == user
                    && p.status != ParticipantStatus::Detached
            }) {
                continue;
            }
            let decisions: HashMap<_, _> = room
                .decisions
                .iter()
                .filter(|d| d.room_id == room.room.id && d.status != DecisionStatus::Draft)
                .map(|d| (d.id, d))
                .collect();
            for msg in room.messages.iter().rev() {
                let position = RoomSearchCursor {
                    created_at: msg.created_at,
                    message_id: msg.id,
                };
                if msg.is_interrupted
                    || msg.room_id != room.room.id
                    || !(msg.kind == MessageKind::Decision
                        || (!request.decisions_only
                            && matches!(msg.kind, MessageKind::Chat | MessageKind::OpeningCard)))
                    || request.before.is_some_and(|cursor| position >= cursor)
                {
                    continue;
                }
                let index = hits.partition_point(|h: &RoomSearchHit| h.position > position);
                if index > PAGE_SIZE {
                    continue;
                }
                let decision = msg.decision_id.and_then(|id| decisions.get(&id));
                let text = decision.map(|d| format!("{} · {}", d.title, msg.content));
                let body = text.as_deref().unwrap_or(&msg.content);
                let folded = body.to_lowercase();
                let Some(start) = folded.find(&query) else {
                    continue;
                };
                hits.insert(
                    index,
                    RoomSearchHit {
                        position,
                        room_id: msg.room_id,
                        seq: msg.seq,
                        kind: msg.kind,
                        excerpt: excerpt(body, folded[..start].chars().count()),
                        decision_id: decision.map(|d| d.id),
                        decision_status: decision.map(|d| d.status),
                    },
                );
                hits.truncate(PAGE_SIZE + 1);
            }
        }
        Ok(page(hits))
    }
}
