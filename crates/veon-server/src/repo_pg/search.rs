use async_trait::async_trait;
use sqlx::Row;
use uuid::Uuid;
use veon_protocol::{
    DecisionId, MessageId, RoomId, RoomSearchCursor, RoomSearchHit, RoomSearchPage,
    RoomSearchRequest, UserId,
};

use super::PgRoomRepository;
use crate::error::ServerError;
use crate::repo::RoomSearchRepository;
use crate::repo::search::{PAGE_SIZE, excerpt, page};
use crate::repo_pg_codec::{parse_decision_status, parse_message_kind};

#[async_trait]
impl RoomSearchRepository for PgRoomRepository {
    async fn search_history(
        &self,
        user: UserId,
        request: &RoomSearchRequest,
    ) -> Result<RoomSearchPage, ServerError> {
        // Match literal text. Never select attachment data, private notes or raw context.
        let rows = sqlx::query(
            "WITH visible AS (
                SELECT m.room_id, m.seq, m.id, m.created_at, m.kind,
                       d.id AS decision_id, d.status AS decision_status,
                       COALESCE(d.title || ' · ', '') || m.content AS body
                FROM messages m
                LEFT JOIN decisions d ON m.decision_id = d.id AND m.room_id = d.room_id
                    AND d.status <> 'draft'
                WHERE (m.kind='decision' OR (NOT $3 AND m.kind IN ('chat', 'opening_card')))
                  AND NOT m.is_interrupted
                  AND ($4::timestamptz IS NULL OR (m.created_at, m.id) < ($4, $5))
                  AND EXISTS (SELECT 1 FROM room_participants p WHERE p.room_id=m.room_id
                    AND p.kind='human' AND p.status <> 'detached' AND p.owner_user_id=$1)
             )
             SELECT *, strpos(lower(body), lower($2)) AS match_position
             FROM visible WHERE strpos(lower(body), lower($2)) > 0
             ORDER BY created_at DESC, id DESC LIMIT $6",
        )
        .bind(user.as_uuid())
        .bind(&request.query)
        .bind(request.decisions_only)
        .bind(request.before.map(|c| c.created_at))
        .bind(request.before.map(|c| c.message_id.as_uuid()))
        .bind(i64::try_from(PAGE_SIZE + 1).unwrap_or(i64::MAX))
        .fetch_all(&self.pool)
        .await?;
        let mut hits = Vec::with_capacity(rows.len());
        for row in rows {
            let start = row.try_get::<i32, _>("match_position")?.saturating_sub(1);
            hits.push(RoomSearchHit {
                position: RoomSearchCursor {
                    created_at: row.try_get("created_at")?,
                    message_id: MessageId::from_uuid(row.try_get("id")?),
                },
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                seq: row.try_get("seq")?,
                kind: parse_message_kind(row.try_get("kind")?)?,
                excerpt: excerpt(row.try_get("body")?, usize::try_from(start).unwrap_or(0)),
                decision_id: row
                    .try_get::<Option<Uuid>, _>("decision_id")?
                    .map(DecisionId::from_uuid),
                decision_status: row
                    .try_get::<Option<&str>, _>("decision_status")?
                    .map(parse_decision_status)
                    .transpose()?,
            });
        }
        Ok(page(hits))
    }
}
