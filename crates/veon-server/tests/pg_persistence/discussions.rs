use super::*;
use veon_protocol::{ProjectId, ProjectResponse, RoomCreationId};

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

async fn exercise(server: &ManagedServer) -> Result<(ProjectId, Vec<RoomId>)> {
    let key = RoomCreationId::new();
    let project: ProjectResponse = server
        .post_json("/api/v1/projects", OWNER, &json!({"name":"New ideas"}))
        .await?;
    let project_id = project.snapshot.project.id;
    let request = json!({"title":" Same name ", "project_id":project_id, "creation_id":key});
    assert!(lookup(server, OWNER, key).await?.is_none());
    let (first, second): (RoomSnapshotPayload, RoomSnapshotPayload) = tokio::try_join!(
        server.post_json(ROOMS, OWNER, &request),
        server.post_json(ROOMS, OWNER, &request),
    )?;
    assert_eq!(first.room.id, second.room.id);
    assert_eq!(first.participants, second.participants);
    assert_eq!(first.participants.len(), 1);
    assert_eq!(first.room.title, "Same name");
    assert_eq!(first.room.project_id, Some(project_id));
    assert_eq!(first.room.work_item_id, None);
    let room = first.room.id;
    let denied = server
        .client
        .post(server.http_url(ROOMS))
        .bearer_auth(PEER)
        .json(&request)
        .send()
        .await?;
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);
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
        quick,
        json!({"title":"Other", "project_id":project_id,"creation_id":key}),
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
        assert_eq!(snapshot.room.project_id, Some(project_id));
        assert_eq!(snapshot.participants, first.participants);
    }
    let mut ids = vec![room, peer.room.id];
    for data in [
        json!({"title":"Same name","project_id":project_id,"creation_id":RoomCreationId::new()}),
        json!({"title":"Same name"}),
        json!({"title":"Same name"}),
    ] {
        let created: RoomSnapshotPayload = restarted.post_json(ROOMS, OWNER, &data).await?;
        assert!(!ids.contains(&created.room.id));
        assert_eq!(created.participants.len(), 1);
        ids.push(created.room.id);
    }
    Ok((project_id, ids))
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
    let (project, ids) = exercise(&server).await?;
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
    sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(project.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}
