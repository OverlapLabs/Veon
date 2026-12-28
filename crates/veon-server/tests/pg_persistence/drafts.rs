use super::*;
use veon_protocol::{
    ApproveDecisionDraftRequest, ConfirmDecisionRequest, DecisionId, DecisionStatus,
    UpsertDecisionDraftRequest,
};
use veon_server::{error::ServerError, repo::DraftWrite};

async fn check_creation_retry(
    restarted: veon_server::actor::RoomActorHandle,
    author: UserId,
    reviewer: UserId,
    create: UpsertDecisionDraftRequest,
    expected: &DecisionRecord,
) -> Result<()> {
    let mut events = restarted.subscribe();
    assert_eq!(
        restarted
            .upsert_decision_draft(author, create.clone())
            .await?,
        *expected
    );
    assert!(matches!(
        restarted
            .upsert_decision_draft(reviewer, create.clone())
            .await,
        Err(ServerError::Conflict(_))
    ));
    let changed = UpsertDecisionDraftRequest {
        content: "Changed".into(),
        ..create
    };
    assert!(matches!(
        restarted.upsert_decision_draft(author, changed).await,
        Err(ServerError::Conflict(_))
    ));
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));
    Ok(())
}

async fn create_room(
    repo: Arc<dyn RoomRepository>,
    handles: &[String; 2],
) -> Result<(RoomId, UserId, UserId)> {
    let server = ManagedServer::start(repo, None).await?;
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
    Ok((id, author, reviewer))
}

async fn exercise(repo: Arc<dyn RoomRepository>, handles: &[String; 2]) -> Result<RoomId> {
    let (id, author, reviewer) = create_room(Arc::clone(&repo), handles).await?;
    let actor = || async {
        RoomRegistry::with_repository(Arc::clone(&repo))
            .get_room(id)
            .await?
            .context("room")
    };
    let primary = actor().await?;
    let create = UpsertDecisionDraftRequest {
        creation_id: Some(DecisionId::new()),
        content: "Use cursor pagination".to_owned(),
        ..Default::default()
    };
    let draft = primary
        .upsert_decision_draft(author, create.clone())
        .await?;
    assert_eq!(Some(draft.id), create.creation_id);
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
    check_creation_retry(
        actor().await?,
        author,
        reviewer,
        create.clone(),
        &before.decisions[0],
    )
    .await?;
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
        primary.upsert_decision_draft(author, create).await,
        Err(ServerError::Conflict(_))
    ));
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
async fn draft_creation_ids_are_insert_only_and_do_not_deduplicate_by_title() -> Result<()> {
    let server = ManagedServer::start(Arc::new(InMemoryRoomRepository::new()), None).await?;
    let user = "dev:author:Author";
    let mut paths = Vec::new();
    for name in ["A", "B"] {
        let group: RoomSnapshotPayload = server
            .post_json("/api/v1/rooms", user, &json!({"title":name}))
            .await?;
        paths.push(format!("/api/v1/rooms/{}/decisions/draft", group.room.id));
    }
    let id = DecisionId::new();
    let body = json!({"creation_id":id, "content":"cursor"});
    let (first, retry): (DecisionRecord, DecisionRecord) = tokio::try_join!(
        server.post_json(&paths[0], user, &body),
        server.post_json(&paths[0], user, &body)
    )?;
    assert_eq!(first.id, id);
    assert_eq!(first, retry);
    let different: DecisionRecord = server
        .post_json(
            &paths[0],
            user,
            &json!({"creation_id":DecisionId::new(),"content":"cursor"}),
        )
        .await?;
    assert_ne!(different.id, id);
    for (path, input, status) in [
        (&paths[1], body, reqwest::StatusCode::CONFLICT),
        (
            &paths[0],
            json!({"creation_id":id,"decision_id":different.id,"content":"edit"}),
            reqwest::StatusCode::BAD_REQUEST,
        ),
        (
            &paths[0],
            json!({"creation_id":id,"expected_revision":1,"content":"edit"}),
            reqwest::StatusCode::BAD_REQUEST,
        ),
    ] {
        let response = server
            .client
            .post(server.http_url(path))
            .bearer_auth(user)
            .json(&input)
            .send()
            .await?;
        assert_eq!(response.status(), status);
    }
    assert_eq!(
        server.get_snapshot(first.room_id, user).await?.decisions,
        [first, different]
    );
    Ok(())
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
