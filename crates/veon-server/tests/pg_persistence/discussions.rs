use super::*;
use veon_protocol::RoomCreationId;

const OWNER: &str = "dev:discussionowner:Owner";
const PEER: &str = "dev:discussionpeer:Peer";
const ROOMS: &str = "/api/v1/rooms";

async fn lookup(
    server: &ManagedServer,
    token: &str,
    key: RoomCreationId,
) -> Result<Option<RoomSnapshotPayload>> {
    Ok(server
        .client
        .get(server.http_url(&format!("{ROOMS}/creations/{key}")))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

async fn exercise(server: &ManagedServer) -> Result<Vec<RoomId>> {
    let key = RoomCreationId::new();
    let request = json!({"title":" Same name ", "creation_id":key});
    assert!(lookup(server, OWNER, key).await?.is_none());
    let (first, second): (RoomSnapshotPayload, RoomSnapshotPayload) = tokio::try_join!(
        server.post_json(ROOMS, OWNER, &request),
        server.post_json(ROOMS, OWNER, &request),
    )?;
    assert_eq!(first.room.id, second.room.id);
    assert_eq!(first.participants, second.participants);
    assert_eq!(first.participants.len(), 1);
    assert_eq!(first.room.title, "Same name");
    let room = first.room.id;
    assert!(lookup(server, PEER, key).await?.is_none());
    let quick = json!({"title":"Same name", "creation_id":key});
    let peer: RoomSnapshotPayload = server.post_json(ROOMS, PEER, &quick).await?;
    assert_ne!(peer.room.id, room);
    assert_eq!(
        lookup(server, PEER, key)
            .await?
            .context("peer room")?
            .room
            .id,
        peer.room.id
    );
    for altered in [
        json!({"title":"Same name","default_turn_limit":6,"creation_id":key}),
        json!({"title":"Other","creation_id":key}),
    ] {
        let conflict = server
            .client
            .post(server.http_url(ROOMS))
            .bearer_auth(OWNER)
            .json(&altered)
            .send()
            .await?;
        assert_eq!(conflict.status(), reqwest::StatusCode::CONFLICT);
    }
    let _: Value = server
        .post_json(&format!("{ROOMS}/{room}/archive"), OWNER, &json!({}))
        .await?;
    let restarted = ManagedServer::start(Arc::clone(&server.repo), None).await?;
    let stored = lookup(&restarted, OWNER, key)
        .await?
        .context("recovered room")?;
    let retry: RoomSnapshotPayload = restarted.post_json(ROOMS, OWNER, &request).await?;
    for snapshot in [stored, retry] {
        assert_eq!(snapshot.room.id, room);
        assert_eq!(snapshot.room.state, RoomState::Archived);
        assert_eq!(snapshot.participants, first.participants);
    }
    let mut ids = vec![room, peer.room.id];
    for data in [
        json!({"title":"Same name","creation_id":RoomCreationId::new()}),
        json!({"title":"Same name"}),
        json!({"title":"Same name"}),
    ] {
        let created: RoomSnapshotPayload = restarted.post_json(ROOMS, OWNER, &data).await?;
        assert!(!ids.contains(&created.room.id));
        assert_eq!(created.participants.len(), 1);
        ids.push(created.room.id);
    }
    Ok(ids)
}

#[tokio::test]
async fn retired_routes_and_legacy_bindings_cannot_create_a_chat() -> Result<()> {
    use reqwest::{Method, StatusCode};
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    let id = RoomId::new();
    for (method, suffix) in [
        (Method::GET, String::new()),
        (Method::POST, String::new()),
        (Method::PATCH, format!("/{id}")),
        (Method::POST, format!("/{id}/rooms")),
        (Method::DELETE, format!("/{id}/rooms/{id}")),
        (Method::POST, format!("/{id}/milestones")),
        (Method::POST, format!("/{id}/work-items/{id}/room")),
        (Method::POST, format!("/{id}/patches")),
    ] {
        let url = server.http_url(&format!("/api/v1/projects{suffix}"));
        let response = server
            .client
            .request(method, url)
            .bearer_auth(OWNER)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    for mut body in [
        json!({"project_id": id}),
        json!({"work_item_id": id}),
        json!({"mode":"work_item"}),
        json!({"mode":"persistent"}),
    ] {
        let key = RoomCreationId::new();
        body["title"] = json!("Legacy");
        body["creation_id"] = json!(key);
        let response = server
            .client
            .post(server.http_url(ROOMS))
            .bearer_auth(OWNER)
            .json(&body)
            .send()
            .await?;
        assert!(matches!(
            response.status(),
            StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
        ));
        assert!(lookup(&server, OWNER, key).await?.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn discussion_retries_match_the_creator_and_request_after_reload() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    exercise(&server).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_discussion_retries_and_creator_membership_are_atomic() -> Result<()> {
    use veon_server::repo::DiscussionCreation;
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let server = ManagedServer::start(
        Arc::new(PgRoomRepository::new(pool.clone())),
        Some(pool.clone()),
    )
    .await?;
    let ids = exercise(&server).await?;
    let template = server.get_snapshot(ids[0], OWNER).await?;
    let mut room = template.room;
    room.id = RoomId::new();
    room.state = RoomState::Idle;
    let mut creator = template.participants[0].clone();
    creator.id = ParticipantId::new();
    creator.room_id = room.id;
    // A nonexistent device forces the membership insert to fail after the room insert.
    creator.device_id = Some(DeviceId::new());
    let key = RoomCreationId::new();
    let change = DiscussionCreation {
        room: &room,
        creator: &creator,
        creation_id: Some(key),
    };
    assert!(server.repo.create_discussion(change).await.is_err());
    assert!(lookup(&server, OWNER, key).await?.is_none());
    assert!(server.repo.load_room(room.id).await?.is_none());
    sqlx::query("DELETE FROM rooms WHERE id = ANY($1)")
        .bind(ids.into_iter().map(RoomId::as_uuid).collect::<Vec<_>>())
        .execute(&pool)
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL"]
async fn legacy_chat_keeps_its_history_and_membership_without_cross_room_context() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let repo: Arc<dyn RoomRepository> = Arc::new(PgRoomRepository::new(pool.clone()));
    let server = ManagedServer::start(repo.clone(), Some(pool.clone())).await?;
    let chat: RoomSnapshotPayload = server
        .post_json(ROOMS, OWNER, &json!({"title":"Existing"}))
        .await?;
    let room = chat.room.id;
    let mut ws = connect_ws(&server.ws_url(), OWNER, DeviceId::new(), room).await?;
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id: room,
            content: "Keep this".into(),
            mentions: vec![],
            attachments: vec![],
            reply_to_seq: None,
        }),
    )
    .await?;
    wait_for_event(&mut ws, |event| match event {
        WsEvent::MessageCreated(m) if m.content == "Keep this" => Some(()),
        _ => None,
    })
    .await?;
    drop(ws);
    drop(server);
    let project = uuid::Uuid::now_v7();
    let item = uuid::Uuid::now_v7();
    sqlx::query("INSERT INTO projects(id,name,created_by) VALUES ($1,'Legacy',$2)")
        .bind(project)
        .bind(chat.room.created_by.as_uuid())
        .execute(&pool)
        .await?;
    sqlx::query(
        "INSERT INTO work_items(id,project_id,title,target_outcome,task_room_id)
        VALUES ($1,$2,'Legacy','Retired',$3)",
    )
    .bind(item)
    .bind(project)
    .bind(room.as_uuid())
    .execute(&pool)
    .await?;
    sqlx::query("UPDATE rooms SET project_id=$1, work_item_id=$2, mode='work_item' WHERE id=$3")
        .bind(project)
        .bind(item)
        .bind(room.as_uuid())
        .execute(&pool)
        .await?;
    sqlx::query("INSERT INTO checkpoints(id,room_id,round_id,kind,title,summary,resets_context,upstream_review_for)
        VALUES ($1,$2,0,'blocked','Legacy','Retired',false,$3)")
        .bind(uuid::Uuid::now_v7()).bind(room.as_uuid()).bind(uuid::Uuid::now_v7()).execute(&pool).await?;
    let restarted = ManagedServer::start(repo, Some(pool.clone())).await?;
    let restored = restarted.get_snapshot(room, OWNER).await?;
    assert_eq!(restored.room.mode, RoomMode::Standalone);
    assert!(restored.messages.iter().any(|m| m.content == "Keep this"));
    assert_eq!(restored.checkpoints.len(), 0);
    let url = restarted.http_url(&format!("{ROOMS}/{room}"));
    let denied = restarted.client.get(url).bearer_auth(PEER).send().await?;
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);
    let _: Value = restarted
        .post_json(&format!("{ROOMS}/{room}/archive"), OWNER, &json!({}))
        .await?;
    let unchanged: bool = sqlx::query_scalar(
        "SELECT project_id=$1 AND work_item_id=$2 AND mode='work_item' FROM rooms WHERE id=$3",
    )
    .bind(project)
    .bind(item)
    .bind(room.as_uuid())
    .fetch_one(&pool)
    .await?;
    assert!(unchanged);
    sqlx::query("DELETE FROM rooms WHERE id=$1")
        .bind(room.as_uuid())
        .execute(&pool)
        .await?;
    sqlx::query("DELETE FROM projects WHERE id=$1")
        .bind(project)
        .execute(&pool)
        .await?;
    Ok(())
}
