use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::json;
use veon_protocol::{
    DecisionId, DecisionRecord, EvidenceId, ProjectId, ProjectResponse, RoomId,
    RoomSnapshotPayload, UserId, WorkItemId,
};
use veon_server::db::connect_and_migrate;
use veon_server::repo::{InMemoryRoomRepository, RoomRepository};
use veon_server::repo_pg::PgRoomRepository;

use super::ManagedServer;

struct Fixture {
    project: ProjectId,
    source: RoomId,
    target: RoomId,
    first: DecisionId,
    second: DecisionId,
    api: WorkItemId,
    ui: WorkItemId,
    proof: EvidenceId,
}

async fn create_pair(server: &ManagedServer, token: &str) -> Result<Fixture> {
    let project: ProjectResponse = server
        .post_json("/api/v1/projects", token, &json!({"name":"Feed"}))
        .await?;
    let project = project.snapshot.project.id;
    let base = format!("/api/v1/projects/{project}");
    let created: ProjectResponse = server
        .post_json(
            &format!("{base}/work-items"),
            token,
            &json!({"title":"API", "target_outcome":"API"}),
        )
        .await?;
    let mut work = created.snapshot.work_items[0].clone();
    let api = work.id;
    let room: RoomSnapshotPayload = server
        .post_json(&format!("{base}/work-items/{api}/room"), token, &json!({}))
        .await?;
    let source = room.room.id;
    let decisions = format!("/api/v1/rooms/{source}/decisions");
    let draft: DecisionRecord = server
        .post_json(
            &format!("{decisions}/draft"),
            token,
            &json!({"title":"Paging", "content":"Offset"}),
        )
        .await?;
    let first = draft.id;
    let _: DecisionRecord = server
        .post_json(&format!("{decisions}/{first}/confirm"), token, &json!({}))
        .await?;
    let assessed: DecisionRecord = server
        .post_json(
            &format!("{decisions}/{first}/verify"),
            token,
            &json!({"evidences":[{"kind":"test","reference":"run","summary":"ok"}]}),
        )
        .await?;
    work.id = WorkItemId::new();
    work.title = "UI".into();
    work.target_outcome = "UI".into();
    let ui = work.id;
    work.depends_on_work_item_ids.push(api);
    let _: ProjectResponse = server
        .post_json(
            &format!("{base}/patches"),
            token,
            &json!({"source_decision_id":first,"operations":[{"CreateWorkItem":work}]}),
        )
        .await?;
    let target: RoomSnapshotPayload = server
        .post_json(&format!("{base}/work-items/{ui}/room"), token, &json!({}))
        .await?;
    assert_eq!(target.inherited_decisions[0].id, first);
    let draft: DecisionRecord = server
        .post_json(
            &format!("{decisions}/draft"),
            token,
            &json!({"title":"Paging", "content":"Cursor","supersedes_decision_id":first}),
        )
        .await?;
    let second = draft.id;
    let _: DecisionRecord = server
        .post_json(&format!("{decisions}/{second}/confirm"), token, &json!({}))
        .await?;
    Ok(Fixture {
        project,
        first,
        second,
        api,
        ui,
        source,
        target: target.room.id,
        proof: assessed.evidences[0].id,
    })
}

async fn scenario(repo: Arc<dyn RoomRepository>, token: &str) -> Result<Fixture> {
    let server = ManagedServer::start(Arc::clone(&repo), None).await?;
    let pair = create_pair(&server, token).await?;
    let snapshot = server.get_snapshot(pair.target, token).await?;
    let review = snapshot
        .checkpoints
        .iter()
        .find(|cp| cp.upstream_review_for == Some(pair.first))
        .context("missing review")?;
    let review_id = review.id;
    drop(server);
    let server = ManagedServer::start(Arc::clone(&repo), None).await?;
    let dir = format!("/api/v1/projects/{}/patches", pair.project);
    for (id, title) in [(pair.api, "API"), (pair.ui, "UI")] {
        let pending = server.get_snapshot(pair.target, token).await?;
        assert_eq!(pending.inherited_decisions.len(), 0);
        let open: Vec<_> = pending
            .checkpoints
            .iter()
            .filter(|cp| cp.upstream_review_for.is_some())
            .collect();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].id, review_id);
        assert!(open[0].resolved_at.is_none());
        let _: ProjectResponse = server
            .post_json(
                &dir,
                token,
                &json!({
                    "source_decision_id":pair.second,"operations":[{"UpdateWorkItemScope":{
                        "work_item_id":id, "target_outcome": title, "acceptance_criteria":[]
                    }}]
                }),
            )
            .await?;
    }
    drop(server);
    let server = ManagedServer::start(repo, None).await?;
    let settled = server.get_snapshot(pair.target, token).await?;
    assert_eq!(settled.inherited_decisions.len(), 1);
    assert_eq!(settled.inherited_decisions[0].id, pair.second);
    assert!(
        settled
            .checkpoints
            .iter()
            .all(|cp| cp.upstream_review_for.is_none())
    );
    assert!(
        settled
            .checkpoints
            .iter()
            .any(|cp| cp.id == review_id && cp.resolved_at.is_some())
    );
    Ok(pair)
}

#[tokio::test]
async fn a_partial_adoption_does_not_upgrade_a_dependent_items_own_contract() -> Result<()> {
    scenario(Arc::new(InMemoryRoomRepository::new()), "dev:owner:Owner").await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_restores_and_retires_only_the_relevant_upstream_review() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let handle = format!("review_{}", UserId::new());
    let pair = scenario(
        Arc::new(PgRoomRepository::new(pool.clone())),
        &format!("dev:{handle}:Owner"),
    )
    .await?;
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(pair.project.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM rooms WHERE id = $1 OR id = $2")
        .bind(pair.source.as_uuid())
        .bind(pair.target.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM evidences WHERE id = $1")
        .bind(pair.proof.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE auth_provider = 'dev' AND handle = $1")
        .bind(handle)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
