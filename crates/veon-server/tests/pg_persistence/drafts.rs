use super::*;
use veon_protocol::{
    ApproveDecisionDraftRequest, ConfirmDecisionRequest, DecisionStatus, UpsertDecisionDraftRequest,
};
use veon_server::{error::ServerError, repo::DraftWrite};

async fn exercise(repo: Arc<dyn RoomRepository>, handles: &[String; 2]) -> Result<RoomId> {
    let server = ManagedServer::start(Arc::clone(&repo), None).await?;
    let owner = format!("dev:{}:Author", handles[0]);
    let room: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", &owner, &json!({"title":"Review"}))
        .await?;
    let id = room.room.id;
    let author = room.room.created_by;
    let invite: RoomInvite = server
        .post_json(&format!("/api/v1/rooms/{id}/invites"), &owner, &json!({}))
        .await?;
    let joined: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            &format!("dev:{}:Reviewer", handles[1]),
            &json!({"invite_token":invite.invite_token}),
        )
        .await?;
    let reviewer = joined
        .participants
        .iter()
        .find(|p| p.owner_user_id != author)
        .context("reviewer")?
        .owner_user_id;
    let actor = || async {
        RoomRegistry::with_repository(Arc::clone(&repo))
            .get_room(id)
            .await?
            .context("room")
    };
    let primary = actor().await?;
    let draft = primary
        .upsert_decision_draft(
            author,
            UpsertDecisionDraftRequest {
                content: "Use cursor pagination".to_owned(),
                ..Default::default()
            },
        )
        .await?;
    let older = actor().await?;
    let edit = UpsertDecisionDraftRequest {
        decision_id: Some(draft.id),
        expected_revision: Some(draft.draft_revision),
        content: "Use offsets".to_owned(),
        ..Default::default()
    };
    primary
        .approve_decision_draft(reviewer, draft.id, ApproveDecisionDraftRequest::default())
        .await?;
    let before = repo.load_room(id).await?.context("saved draft")?;
    assert!(before.decisions[0].approved_by_user_ids.contains(&reviewer));
    // A stale editor and a stale confirmer must preserve signatures even at the same revision.
    assert!(matches!(
        older.upsert_decision_draft(author, edit.clone()).await,
        Err(ServerError::Conflict(_))
    ));
    assert!(matches!(
        older
            .confirm_decision(author, draft.id, ConfirmDecisionRequest::default())
            .await,
        Err(ServerError::Conflict(_))
    ));
    assert!(matches!(
        repo.save_draft(DraftWrite {
            previous: None,
            draft: &draft
        })
        .await,
        Err(ServerError::Conflict(_))
    ));
    assert_eq!(repo.load_room(id).await?, Some(before));

    let signed = actor().await?;
    primary
        .confirm_decision(author, draft.id, ConfirmDecisionRequest::default())
        .await?;
    assert!(matches!(
        signed.upsert_decision_draft(author, edit).await,
        Err(ServerError::Conflict(_))
    ));
    assert!(matches!(
        signed
            .approve_decision_draft(reviewer, draft.id, ApproveDecisionDraftRequest::default())
            .await,
        Err(ServerError::Conflict(_))
    ));
    let published = repo.load_room(id).await?.context("decision")?;
    assert_eq!(published.decisions.len(), 1);
    assert_eq!(published.decisions[0].status, DecisionStatus::Confirmed);
    assert_eq!(published.decisions[0].content, draft.content);
    assert!(
        published.decisions[0]
            .approved_by_user_ids
            .contains(&reviewer)
    );
    assert_eq!(published.messages.len(), 1);
    Ok(id)
}

#[tokio::test]
async fn stale_drafts_cannot_overwrite_signatures_or_published_decisions() -> Result<()> {
    exercise(
        Arc::new(InMemoryRoomRepository::new()),
        &["author".into(), "reviewer".into()],
    )
    .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_rejects_stale_draft_writes_from_other_room_actors() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let handles = ["a", "b"].map(|prefix| format!("{prefix}_{}", UserId::new()));
    let id = exercise(Arc::new(PgRoomRepository::new(pool.clone())), &handles).await?;
    sqlx::query("DELETE FROM rooms WHERE id=$1")
        .bind(id.as_uuid())
        .execute(&pool)
        .await?;
    sqlx::query("DELETE FROM users WHERE auth_provider='dev' AND handle=ANY($1)")
        .bind(&handles[..])
        .execute(&pool)
        .await?;
    Ok(())
}
