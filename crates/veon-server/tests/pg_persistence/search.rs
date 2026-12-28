use super::*;
use veon_protocol::{DecisionStatus, RoomSearchPage, RoomSummary};

const ME: &str = "dev:search_member:Member";
const OTHER: &str = "dev:search_other:Other";
const SEARCH: &str = "/api/v1/rooms/search";

async fn seed(server: &ManagedServer) -> Result<RoomId> {
    let room: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", ME, &json!({"title":"History"}))
        .await?;
    let room_id = room.room.id;
    let mut ws = connect_ws(&server.ws_url(), ME, DeviceId::new(), room_id).await?;
    for i in 1..=22 {
        let content = format!("{} Result[_%] 末页 {i}", "举例".repeat(110));
        send_ws(
            &mut ws,
            WsEvent::MessageSend(MessageSendPayload {
                room_id,
                content,
                mentions: vec![],
                attachments: vec![],
                reply_to_seq: None,
            }),
        )
        .await?;
        wait_for_event(&mut ws, |event| match event {
            WsEvent::MessageCreated(msg) if msg.seq == i => Some(()),
            _ => None,
        })
        .await?;
    }
    let path = format!("/api/v1/rooms/{room_id}/decisions");
    let draft: DecisionRecord = server
        .post_json(
            &format!("{path}/draft"),
            ME,
            &json!({"title":"终止条件", "content":"末页返回 null"}),
        )
        .await?;
    let unpublished: RoomSearchPage = server
        .post_json(SEARCH, ME, &json!({"query":"终止条件"}))
        .await?;
    assert_eq!(unpublished.hits, vec![]);
    let _: DecisionRecord = server
        .post_json(&format!("{path}/{}/confirm", draft.id), ME, &json!({}))
        .await?;
    let _: RoomSummary = server
        .post_json(&format!("/api/v1/rooms/{room_id}/archive"), ME, &json!({}))
        .await?;
    Ok(room_id)
}

async fn exercise(server: &ManagedServer) -> Result<RoomId> {
    let room = seed(server).await?;
    let unrelated: RoomSearchPage = server
        .post_json(SEARCH, OTHER, &json!({"query":"末页"}))
        .await?;
    assert_eq!(unrelated.hits, vec![]);
    let first: RoomSearchPage = server
        .post_json(SEARCH, ME, &json!({"query":"  result[_%] "}))
        .await?;
    assert_eq!(first.hits.len(), 20);
    assert!(first.hits.iter().all(|h| h.room_id == room
        && h.excerpt.starts_with('…')
        && h.excerpt.contains("Result[_%] 末页")
        && h.excerpt.chars().count() < 200));
    let cursor = first.next.context("missing cursor")?;
    let second: RoomSearchPage = server
        .post_json(SEARCH, ME, &json!({"query":"result[_%]", "before":cursor}))
        .await?;
    assert_eq!(second.hits.len(), 2);
    assert!(second.next.is_none());
    let mut seqs: Vec<_> = first
        .hits
        .iter()
        .chain(&second.hits)
        .map(|h| h.seq)
        .collect();
    seqs.sort_unstable();
    assert_eq!(seqs, (1..=22).collect::<Vec<_>>());
    for query in ["终止条件", "NULL", "末页"] {
        let matches: RoomSearchPage = server
            .post_json(SEARCH, ME, &json!({"query":query, "decisions_only":true}))
            .await?;
        assert_eq!(matches.hits.len(), 1);
        let hit = &matches.hits[0];
        assert_eq!(hit.decision_status, Some(DecisionStatus::Confirmed));
        assert!(hit.decision_id.is_some());
        assert_eq!(hit.kind, MessageKind::Decision);
    }
    for query in [" ", &"问".repeat(129), "\0"] {
        let invalid = server
            .client
            .post(server.http_url(SEARCH))
            .bearer_auth(ME)
            .json(&json!({"query":query}))
            .send()
            .await?;
        assert_eq!(invalid.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    Ok(room)
}

#[tokio::test]
async fn history_search_only_reads_published_text_in_joined_rooms() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::default()), None).await?;
    exercise(&server).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_scopes_history_and_pages_through_archived_text() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let server = ManagedServer::start(
        Arc::new(PgRoomRepository::new(pool.clone())),
        Some(pool.clone()),
    )
    .await?;
    let id = exercise(&server).await?;
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(id.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}
