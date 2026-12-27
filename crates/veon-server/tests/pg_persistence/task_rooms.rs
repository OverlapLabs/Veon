use super::*;
use veon_protocol::{ProjectId, ProjectResponse, WorkItemId};

const OWNER: &str = "dev:taskroom:Owner";
const ROOMS: &str = "/api/v1/rooms";

async fn create_item(
    server: &ManagedServer,
    project: ProjectId,
    title: &str,
) -> Result<WorkItemId> {
    let result: ProjectResponse = server
        .post_json(
            &format!("/api/v1/projects/{project}/work-items"),
            OWNER,
            &json!({"title":title,"target_outcome":"Display the next page"}),
        )
        .await?;
    Ok(result
        .snapshot
        .work_items
        .iter()
        .find(|i| i.title == title)
        .context("missing work item")?
        .id)
}

async fn task_rooms(server: &ManagedServer) -> Result<ProjectId> {
    let result: ProjectResponse = server
        .post_json("/api/v1/projects", OWNER, &json!({"name":"Task rooms"}))
        .await?;
    let project = result.snapshot.project.id;
    let first = create_item(server, project, "Backend").await?;
    let second = create_item(server, project, "Frontend").await?;
    let path = |id| format!("/api/v1/projects/{project}/work-items/{id}/room");
    let custom = |id| {
        json!({
            "title":"  Cursor contract  ", "project_id":project, "work_item_id":id, "default_turn_limit":4
        })
    };
    let room: RoomSnapshotPayload = server.post_json(ROOMS, OWNER, &custom(first)).await?;
    assert_eq!(room.room.mode, RoomMode::WorkItem);
    assert_eq!(room.room.title, "Cursor contract");
    assert_eq!(room.room.default_turn_limit, 4);
    assert_eq!(room.room.work_item_id, Some(first));
    assert_eq!(room.participants.len(), 1);
    assert_eq!(room.participants[0].owner_user_id, room.room.created_by);
    let repeated: RoomSnapshotPayload = server.post_json(&path(first), OWNER, &json!({})).await?;
    assert_eq!(room.room.id, repeated.room.id);

    let denied = server
        .client
        .post(server.http_url(ROOMS))
        .bearer_auth("dev:taskguest:Guest")
        .json(&custom(first))
        .send()
        .await?;
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);

    let path = path(second);
    let custom = custom(second);
    let empty = json!({});
    let (a, b): (RoomSnapshotPayload, RoomSnapshotPayload) = tokio::try_join!(
        server.post_json(ROOMS, OWNER, &custom),
        server.post_json(&path, OWNER, &empty),
    )?;
    assert_eq!(a.room.id, b.room.id);
    let reloaded = RoomRegistry::with_repository(Arc::clone(&server.repo));
    let stored = server
        .repo
        .load_project_snapshot(project)
        .await?
        .context("missing project")?;
    for (item, expected) in [(first, room.room.id), (second, a.room.id)] {
        let task = stored
            .work_items
            .iter()
            .find(|w| w.id == item)
            .context("missing item")?;
        assert_eq!(task.task_room_id, Some(expected));
        let actor = reloaded
            .get_room(expected)
            .await?
            .context("missing task room")?;
        let snap = actor.snapshot(None).await?;
        assert_eq!(snap.room.project_id, Some(project));
        assert_eq!(snap.room.work_item_id, Some(item));
        assert_eq!(snap.participants.len(), 1);
    }
    let created = reloaded.list_rooms_for_user(room.room.created_by).await?;
    assert_eq!(
        created
            .iter()
            .filter(|r| r.project_id == Some(project))
            .count(),
        2
    );
    assert!(
        !created
            .iter()
            .any(|r| r.project_id.is_none() && r.created_at >= room.room.created_at)
    );
    legacy_bindings(server, project).await?;
    Ok(project)
}

async fn legacy_bindings(server: &ManagedServer, project: ProjectId) -> Result<()> {
    let single = create_item(server, project, "Legacy").await?;
    let ambiguous = create_item(server, project, "Two candidates").await?;
    let private = create_item(server, project, "Not a member").await?;
    let mut original = None;
    for id in [single, ambiguous, ambiguous, private] {
        let token = if id == private {
            "dev:taskguest:Guest"
        } else {
            OWNER
        };
        let mut room: RoomSnapshotPayload = server
            .post_json(ROOMS, token, &json!({"title":"Legacy discussion"}))
            .await?;
        if id == single {
            original = Some(room.room.id);
        }
        room.room.project_id = Some(project);
        room.room.work_item_id = Some(id);
        room.room.mode = RoomMode::WorkItem;
        server.repo.save_room(&room.room).await?;
    }
    let fresh = ManagedServer::start(Arc::clone(&server.repo), None).await?;
    let path = |id| format!("/api/v1/projects/{project}/work-items/{id}/room");
    let recovered: RoomSnapshotPayload = fresh.post_json(&path(single), OWNER, &json!({})).await?;
    assert_eq!(Some(recovered.room.id), original);
    for (id, expected) in [
        (ambiguous, reqwest::StatusCode::CONFLICT),
        (private, reqwest::StatusCode::FORBIDDEN),
    ] {
        let response = fresh
            .client
            .post(fresh.http_url(&path(id)))
            .bearer_auth(OWNER)
            .send()
            .await?;
        assert_eq!(response.status(), expected);
    }
    let latest = fresh
        .repo
        .load_project_snapshot(project)
        .await?
        .context("missing project")?;
    for (id, expected) in [(single, original), (ambiguous, None), (private, None)] {
        let item = latest
            .work_items
            .iter()
            .find(|w| w.id == id)
            .context("missing item")?;
        assert_eq!(item.task_room_id, expected);
    }
    Ok(())
}

#[tokio::test]
async fn both_task_room_entry_points_reuse_one_room_per_item() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    task_rooms(&server).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_both_task_room_entry_points_reuse_one_room_per_item() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let server = ManagedServer::start(
        Arc::new(PgRoomRepository::new(pool.clone())),
        Some(pool.clone()),
    )
    .await?;
    let project = task_rooms(&server).await?;
    sqlx::query("DELETE FROM rooms WHERE project_id = $1")
        .bind(project.as_uuid())
        .execute(&pool)
        .await?;
    sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(project.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}
