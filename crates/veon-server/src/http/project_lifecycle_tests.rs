// Exercise the same JSON and authenticated handlers as the router without a TCP listener.
use std::sync::Arc;

use anyhow::Result;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use veon_protocol::{
    ProjectId, ProjectResponse, ProjectRole, ProjectStatus, UserId, WorkItemStatus,
};

use super::{
    AppState, RoomRegistry, add_work_item_evidence, create_invite, create_project, create_room,
    create_work_item, get_project, get_room_snapshot, join_room, list_projects, update_work_item,
};
use crate::auth::DevTokenAuthProvider;
use crate::error::ServerError;
use crate::project_lifecycle::{set_member, update_project};

fn owner() -> HeaderMap {
    headers("Bearer dev:lin:Lin")
}

fn guest() -> HeaderMap {
    headers("Bearer dev:zhou:Zhou")
}

fn headers(token: &'static str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", HeaderValue::from_static(token));
    headers
}

fn body<T: DeserializeOwned>(value: Value) -> Result<Json<T>> {
    Ok(Json(serde_json::from_value(value)?))
}

async fn fixture() -> Result<(State<Arc<AppState>>, ProjectId)> {
    let state = State(Arc::new(AppState {
        auth: Arc::new(DevTokenAuthProvider),
        rooms: RoomRegistry::new(),
        db: None,
    }));
    let Json(created) =
        create_project(state.clone(), owner(), body(json!({"name":"Search"}))?).await?;
    let project = created.snapshot.project;
    assert_eq!(project.status, ProjectStatus::Active);
    assert_eq!(project.members[0].role, ProjectRole::Owner);
    Ok((state, project.id))
}

async fn patch(
    state: &State<Arc<AppState>>,
    id: ProjectId,
    fields: Value,
) -> Result<ProjectResponse> {
    Ok(
        update_project(state.clone(), owner(), Path(id), body(fields)?)
            .await?
            .0,
    )
}

#[tokio::test]
async fn dates_and_blockers_survive_edits_without_reviving_old_reasons() -> Result<()> {
    let (state, id) = fixture().await?;
    let updated = patch(&state, id, json!({
        "goal":" Ship search ", "start_date":"2028-02-29", "due_date":"2028-03-04", "status":"in_review"
    })).await?;
    assert_eq!(
        updated.snapshot.project.goal.as_deref(),
        Some("Ship search")
    );
    assert_eq!(updated.snapshot.project.status, ProjectStatus::InReview);
    assert!(
        patch(&state, id, json!({"due_date":"2028-02-28"}))
            .await
            .is_err()
    );
    assert!(
        patch(&state, id, json!({"start_date":"2027-02-29"}))
            .await
            .is_err()
    );
    let cleared = patch(&state, id, json!({"due_date":""})).await?;
    assert!(cleared.snapshot.project.due_date.is_none());
    assert!(cleared.snapshot.project.start_date.is_some());

    let Json(created) = create_work_item(
        state.clone(),
        owner(),
        Path(id),
        body(json!({
            "title":"Query", "target_outcome":"Fast", "due_date":"2028-04-05"
        }))?,
    )
    .await?;
    let item = &created.snapshot.work_items[0];
    assert!(item.due_date.is_some());
    let path = (id, item.id);
    let invalid = update_work_item(
        state.clone(),
        owner(),
        Path(path),
        body(json!({"status":"blocked","blocked_reason":"  "}))?,
    )
    .await;
    assert!(matches!(invalid, Err(ServerError::InvalidPayload(_))));
    let Json(blocked) = update_work_item(
        state.clone(),
        owner(),
        Path(path),
        body(json!({
            "status":"blocked", "blocked_reason":" Needs access ", "due_date":""
        }))?,
    )
    .await?;
    assert_eq!(
        blocked.snapshot.work_items[0].blocked_reason.as_deref(),
        Some("Needs access")
    );
    assert_eq!(blocked.snapshot.work_items[0].due_date, None);
    let Json(ready) =
        update_work_item(state, owner(), Path(path), body(json!({"status":"ready"}))?).await?;
    assert_eq!(ready.snapshot.work_items[0].blocked_reason, None);
    Ok(())
}

#[tokio::test]
async fn completion_requires_verified_scope_and_freezes_project_writes() -> Result<()> {
    let (state, id) = fixture().await?;
    let complete = json!({"status":"completed"});
    assert!(patch(&state, id, complete.clone()).await.is_err());
    let mut ids = Vec::new();
    for title in ["UI", "API"] {
        let Json(created) = create_work_item(
            state.clone(),
            owner(),
            Path(id),
            body(json!({
                "title":title, "target_outcome":"Search"
            }))?,
        )
        .await?;
        let item_id = created.snapshot.work_items[ids.len()].id;
        ids.push(item_id);
        let _ = update_work_item(
            state.clone(),
            owner(),
            Path((id, item_id)),
            body(json!({"status":"cancelled"}))?,
        )
        .await?;
    }
    assert!(patch(&state, id, complete.clone()).await.is_err());
    let path = (id, ids[0]);
    let _ = update_work_item(
        state.clone(),
        owner(),
        Path(path),
        body(json!({"status":"in_review"}))?,
    )
    .await?;
    assert!(patch(&state, id, complete.clone()).await.is_err());
    let _ = update_work_item(
        state.clone(),
        owner(),
        Path(path),
        body(json!({
            "status":"verified", "manual_signoff":"Reviewed the UI"
        }))?,
    )
    .await?;
    let done = patch(&state, id, complete).await?;
    assert_eq!(done.snapshot.project.status, ProjectStatus::Completed);
    for status in ["completed", "archived"] {
        patch(&state, id, json!({"status":status})).await?;
        let denied = update_work_item(
            state.clone(),
            owner(),
            Path(path),
            body(json!({"title":"New name"}))?,
        )
        .await;
        assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    }
    let restored = patch(&state, id, json!({"status":"active"})).await?;
    assert_eq!(
        restored.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );
    Ok(())
}

async fn linked_human(state: &State<Arc<AppState>>, id: ProjectId) -> Result<UserId> {
    let Json(room) = create_room(
        state.clone(),
        owner(),
        body(json!({"title":"Public", "project_id":id}))?,
    )
    .await?;
    let Json(invite) = create_invite(
        state.clone(),
        owner(),
        Path(room.room.id),
        axum::body::Bytes::new(),
    )
    .await?;
    let _ = join_room(
        state.clone(),
        guest(),
        body(json!({"invite_token":invite.invite_token}))?,
    )
    .await?;
    let Json(snapshot) = get_project(state.clone(), owner(), Path(id)).await?;
    assert_eq!(snapshot.snapshot.member_candidates.len(), 1);
    Ok(snapshot.snapshot.member_candidates[0].user_id)
}

#[tokio::test]
async fn room_and_project_grants_remain_separate_and_revocable() -> Result<()> {
    let (state, id) = fixture().await?;
    let user = linked_human(&state, id).await?;
    let Json(other_room) = create_room(
        state.clone(),
        owner(),
        body(json!({"title":"Private","project_id":id}))?,
    )
    .await?;
    assert!(matches!(
        get_project(state.clone(), guest(), Path(id)).await,
        Err(ServerError::Forbidden(_))
    ));
    for (user_id, role) in [(UserId::new(), "viewer"), (user, "owner")] {
        let denied = set_member(
            state.clone(),
            owner(),
            Path(id),
            body(json!({"user_id":user_id,"role":role}))?,
        )
        .await;
        assert!(matches!(denied, Err(ServerError::InvalidPayload(_))));
    }

    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user,"role":"viewer"}))?,
    )
    .await?;
    let Json(list) = list_projects(state.clone(), guest()).await?;
    assert_eq!(list.projects.len(), 1);
    let Json(visible) = get_project(state.clone(), guest(), Path(id)).await?;
    assert_eq!(visible.snapshot.member_candidates.len(), 0);
    assert!(matches!(
        get_room_snapshot(
            state.clone(),
            guest(),
            Path(other_room.room.id),
            axum::extract::Query(super::RoomSnapshotQuery::default()),
        )
        .await,
        Err(ServerError::Forbidden(_))
    ));
    let denied = set_member(
        state.clone(),
        guest(),
        Path(id),
        body(json!({"user_id":user,"role":"member"}))?,
    )
    .await;
    assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    let denied = create_work_item(
        state.clone(),
        guest(),
        Path(id),
        body(json!({"title":"UI","target_outcome":"Fast"}))?,
    )
    .await;
    assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user}))?,
    )
    .await?;
    assert_eq!(
        list_projects(state.clone(), guest())
            .await?
            .0
            .projects
            .len(),
        0
    );
    assert!(get_project(state, guest(), Path(id)).await.is_err());
    Ok(())
}

#[tokio::test]
async fn members_can_edit_and_reviewers_can_sign_only_the_unchanged_scope() -> Result<()> {
    let (state, id) = fixture().await?;
    let user = linked_human(&state, id).await?;
    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user,"role":"member"}))?,
    )
    .await?;
    let Json(created) = create_work_item(
        state.clone(),
        guest(),
        Path(id),
        body(json!({
            "title":"Query", "target_outcome":"Fast"
        }))?,
    )
    .await?;
    let path = (id, created.snapshot.work_items[0].id);
    let Json(review) = update_work_item(
        state.clone(),
        guest(),
        Path(path),
        body(json!({"status":"in_review"}))?,
    )
    .await?;
    let base = veon_protocol::WorkItemReview::from(&review.snapshot.work_items[0]);
    let sign = json!({"status":"verified", "manual_signoff":"Confirmed", "target_outcome":"Fast",
        "expected_work_item":base});
    let denied = update_work_item(state.clone(), guest(), Path(path), body(sign.clone())?).await;
    assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user,"role":"reviewer"}))?,
    )
    .await?;
    for forged in [
        json!({"status":"verified", "manual_signoff":"Confirmed","target_outcome":"Different"}),
        json!({"status":"verified", "manual_signoff":"Confirmed","clear_owner":true}),
    ] {
        let denied = update_work_item(state.clone(), guest(), Path(path), body(forged)?).await;
        assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    }
    let Json(accepted) = update_work_item(state, guest(), Path(path), body(sign)?).await?;
    assert_eq!(
        accepted.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );
    Ok(())
}

#[tokio::test]
async fn work_item_signoffs_are_created_only_during_acceptance() -> Result<()> {
    let (state, id) = fixture().await?;
    let user = linked_human(&state, id).await?;
    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user,"role":"member"}))?,
    )
    .await?;
    let Json(created) = create_work_item(
        state.clone(),
        guest(),
        Path(id),
        body(json!({"title":"Query", "target_outcome":"Fast"}))?,
    )
    .await?;
    let path = (id, created.snapshot.work_items[0].id);
    let submit = |kind: &str| {
        body(json!({
            "kind":kind, "reference":"review", "summary":"Confirmed",
        }))
    };
    for (who, kind) in [(guest(), "human_signoff"), (owner(), " Human_Signoff ")] {
        let result = add_work_item_evidence(state.clone(), who, Path(path), submit(kind)?).await;
        assert!(matches!(result, Err(ServerError::InvalidPayload(_))));
    }

    let Json(updated) =
        add_work_item_evidence(state.clone(), guest(), Path(path), submit("test_pass")?).await?;
    let item = &updated.snapshot.work_items[0];
    assert_eq!(item.status, WorkItemStatus::Backlog);
    assert_eq!(item.verification_evidences.len(), 1);
    assert_eq!(item.verification_evidences[0].kind, "test_pass");

    let _ = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user, "role":"reviewer"}))?,
    )
    .await?;
    let Json(accepted) = update_work_item(
        state.clone(),
        guest(),
        Path(path),
        body(json!({"status":"verified", "manual_signoff":"Confirmed"}))?,
    )
    .await?;
    let item = &accepted.snapshot.work_items[0];
    assert_eq!(item.status, WorkItemStatus::Verified);
    assert_eq!(item.verification_evidences.len(), 2);
    let signoff = &item.verification_evidences[1];
    assert_eq!(signoff.kind, "human_signoff");
    assert!(signoff.reference.contains(&user.to_string()));

    let Json(changed) = set_member(
        state.clone(),
        owner(),
        Path(id),
        body(json!({"user_id":user, "role":"viewer"}))?,
    )
    .await?;
    assert_eq!(&changed.snapshot.work_items[0], item);
    let denied = add_work_item_evidence(state, guest(), Path(path), submit("test_pass")?).await;
    assert!(matches!(denied, Err(ServerError::Forbidden(_))));
    Ok(())
}

mod prerequisites;
