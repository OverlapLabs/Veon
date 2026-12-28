use super::*;

const OWNER: &str = "dev:inviter:Inviter";

async fn invitation_lifecycle(server: &ManagedServer) -> Result<RoomId> {
    let snap: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", OWNER, &json!({"title":"Invite lifecycle"}))
        .await?;
    let room = snap.room.id;
    let path = format!("/api/v1/rooms/{room}");
    let invites = format!("{path}/invites");
    let registry = RoomRegistry::with_repository(Arc::clone(&server.repo));

    let copy = json!({"reuse_active": true});
    let (original, simultaneous): (RoomInvite, RoomInvite) = tokio::try_join!(
        server.post_json(&invites, OWNER, &copy),
        server.post_json(&invites, OWNER, &copy)
    )?;
    assert_eq!(original, simultaneous);
    let outsider = server
        .client
        .post(server.http_url(&invites))
        .bearer_auth("dev:outside:Outside")
        .json(&copy)
        .send()
        .await?;
    assert_eq!(outsider.status(), reqwest::StatusCode::FORBIDDEN);
    registry.resolve_invite(&original.invite_token).await?;
    let next: RoomInvite = server.post_json(&invites, OWNER, &json!({})).await?;
    assert_ne!(original.invite_token, next.invite_token);
    let copied: RoomInvite = server.post_json(&invites, OWNER, &copy).await?;
    assert_eq!(next, copied);
    assert!(
        registry
            .resolve_invite(&original.invite_token)
            .await
            .is_err()
    );
    registry.resolve_invite(&next.invite_token).await?;

    let _: Value = server
        .post_json(&format!("{path}/archive"), OWNER, &json!({}))
        .await?;
    assert!(registry.resolve_invite(&next.invite_token).await.is_err());
    assert!(registry.create_invite(room, None).await.is_err());
    let _: Value = server
        .post_json(&format!("{path}/unarchive"), OWNER, &json!({}))
        .await?;
    assert!(registry.resolve_invite(&next.invite_token).await.is_err());
    let expired = RoomInvite {
        expires_at: chrono::Utc::now() - chrono::Duration::seconds(1),
        ..next
    };
    server.repo.issue_invite(&expired, false).await?;
    let active: RoomInvite = server.post_json(&invites, OWNER, &copy).await?;
    assert_ne!(active.invite_token, expired.invite_token);
    registry.resolve_invite(&active.invite_token).await?;
    Ok(room)
}

#[tokio::test]
async fn invitation_rotation_and_archival_survive_reload() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    invitation_lifecycle(&server).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_invitation_rotation_and_archival_survive_reload() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let server = ManagedServer::start(
        Arc::new(PgRoomRepository::new(pool.clone())),
        Some(pool.clone()),
    )
    .await?;
    let room = invitation_lifecycle(&server).await?;
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(room.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}
