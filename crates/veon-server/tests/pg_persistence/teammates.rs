use super::*;
use veon_protocol::{RoomInvitation, RoomInvitationId};

const LIN: &str = "dev:teammateline:Lin";
const ZHOU: &str = "dev:teammatezhou:Zhou";
const WU: &str = "dev:teammatewu:Wu";
const OFFERS: &str = "/api/v1/invitations";

async fn inbox(server: &ManagedServer, who: &str) -> Result<Vec<RoomInvitation>> {
    Ok(server
        .client
        .get(server.http_url(OFFERS))
        .bearer_auth(who)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

async fn dismiss(server: &ManagedServer, who: &str, id: RoomInvitationId) -> Result<()> {
    server
        .client
        .delete(server.http_url(&format!("{OFFERS}/{id}")))
        .bearer_auth(who)
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

async fn setup(server: &ManagedServer) -> Result<(RoomId, RoomId, UserId)> {
    let old: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", LIN, &json!({"title":"old"}))
        .await?;
    let new: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", LIN, &json!({"title":"new"}))
        .await?;
    let path = format!("/api/v1/rooms/{}", old.room.id);
    let token: RoomInvite = server
        .post_json(&format!("{path}/invites"), LIN, &json!({}))
        .await?;
    let shared: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            ZHOU,
            &json!({"invite_token":token.invite_token}),
        )
        .await?;
    let peer = shared
        .participants
        .iter()
        .find(|p| p.owner_user_id != old.room.created_by)
        .context("missing peer")?
        .owner_user_id;
    let _: Value = server
        .post_json(&format!("{path}/archive"), LIN, &json!({}))
        .await?;
    Ok((old.room.id, new.room.id, peer))
}

async fn exercise(server: &ManagedServer) -> Result<(RoomId, RoomInvitation)> {
    let (shared, room, peer) = setup(server).await?;
    let path = format!("/api/v1/rooms/{room}");
    let send = format!("{path}/invitations");
    let request = json!({"shared_room_id":shared,"recipient_id":peer});
    let invalid = json!({"shared_room_id":room,"recipient_id":peer});
    assert!(
        server
            .post_json::<Value>(&send, LIN, &invalid)
            .await
            .is_err()
    );
    assert!(
        server
            .post_json::<Value>(&send, WU, &request)
            .await
            .is_err()
    );
    let (a, b): (RoomInvitation, RoomInvitation) = tokio::try_join!(
        server.post_json(&send, LIN, &request),
        server.post_json(&send, LIN, &request)
    )?;
    assert_eq!(a, b);
    assert_eq!(inbox(server, ZHOU).await?, std::slice::from_ref(&a));
    assert_eq!(inbox(server, LIN).await?, std::slice::from_ref(&a));
    assert_eq!(inbox(server, WU).await?.len(), 0);
    assert!(server.get_snapshot(room, ZHOU).await.is_err());
    assert!(dismiss(server, WU, a.id).await.is_err());
    let accept = format!("{OFFERS}/{}/accept", a.id);
    for who in [LIN, WU] {
        assert!(
            server
                .post_json::<Value>(&accept, who, &json!({}))
                .await
                .is_err()
        );
    }
    dismiss(server, LIN, a.id).await?;
    assert!(
        server
            .post_json::<Value>(&accept, ZHOU, &json!({}))
            .await
            .is_err()
    );
    let declined: RoomInvitation = server.post_json(&send, LIN, &request).await?;
    dismiss(server, ZHOU, declined.id).await?;
    assert_eq!(inbox(server, LIN).await?.len(), 0);
    let another: RoomInvitation = server.post_json(&send, LIN, &request).await?;
    for cmd in ["archive", "unarchive"] {
        let _: Value = server
            .post_json(&format!("{path}/{cmd}"), LIN, &json!({}))
            .await?;
        assert_eq!(inbox(server, ZHOU).await?.len(), 0);
    }
    server
        .repo
        .invite_teammate(RoomInvitation {
            expires_at: chrono::Utc::now() - chrono::Duration::seconds(1),
            ..another.clone()
        })
        .await?;
    assert_eq!(inbox(server, ZHOU).await?.len(), 0);
    let valid: RoomInvitation = server.post_json(&send, LIN, &request).await?;
    assert_ne!(valid.id, another.id);
    Ok((shared, valid))
}

async fn accept_once(server: &ManagedServer, invite: &RoomInvitation) -> Result<()> {
    assert_eq!(
        inbox(server, ZHOU).await?.as_slice(),
        std::slice::from_ref(invite)
    );
    let path = format!("{OFFERS}/{}/accept", invite.id);
    let body = json!({});
    let (a, b) = tokio::join!(
        server.post_json::<RoomSnapshotPayload>(&path, ZHOU, &body),
        server.post_json::<RoomSnapshotPayload>(&path, ZHOU, &body)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let joined = a.or(b)?;
    assert_eq!(joined.room.id, invite.room_id);
    assert_eq!(joined.participants.len(), 2);
    assert_eq!(joined.messages.len(), 1);
    assert_eq!(joined.messages[0].kind, MessageKind::System);
    assert_eq!(joined.messages[0].room_id, invite.room_id);
    assert_eq!(joined.contexts.len(), 0);
    assert_eq!(inbox(server, LIN).await?.len(), 0);
    assert_eq!(inbox(server, ZHOU).await?.len(), 0);
    Ok(())
}

#[tokio::test]
async fn directed_invitations_require_explicit_acceptance() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    let (_, invite) = exercise(&server).await?;
    accept_once(&server, &invite).await
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_recovers_only_the_outstanding_personal_invitation() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let start = || {
        ManagedServer::start(
            Arc::new(PgRoomRepository::new(pool.clone())),
            Some(pool.clone()),
        )
    };
    let (shared, invite) = exercise(&start().await?).await?;
    accept_once(&start().await?, &invite).await?;
    sqlx::query("DELETE FROM rooms WHERE id = ANY($1)")
        .bind(vec![shared.as_uuid(), invite.room_id.as_uuid()])
        .execute(&pool)
        .await?;
    Ok(())
}
