use std::sync::Arc;

use anyhow::Result;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use serde_json::{Value, json};
use veon_protocol::{
    DecisionId, ProjectId, ProjectSnapshot, VerificationStatus, WorkItem, WorkItemId,
    WorkItemStatus,
};

use super::{body, fixture, owner};
use crate::error::ServerError;
use crate::http::{
    AppState, add_work_item_evidence, apply_roadmap_patch, confirm_decision, create_work_item,
    create_work_item_room, get_project, rollback_roadmap_patch, update_work_item,
    upsert_decision_draft, verify_decision,
};
use crate::work_item_prerequisites::Prerequisites;

struct Project {
    state: State<Arc<AppState>>,
    id: ProjectId,
}

impl Project {
    async fn new() -> Result<Self> {
        let (state, id) = fixture().await?;
        Ok(Self { state, id })
    }

    async fn snapshot(&self) -> Result<ProjectSnapshot> {
        Ok(get_project(self.state.clone(), owner(), Path(self.id))
            .await?
            .0
            .snapshot)
    }

    async fn create(&self, title: &str, deps: &[WorkItemId]) -> Result<WorkItem> {
        let Json(created) = create_work_item(
            self.state.clone(),
            owner(),
            Path(self.id),
            body(
                json!({"title": title, "target_outcome": title, "depends_on_work_item_ids": deps}),
            )?,
        )
        .await?;
        created
            .snapshot
            .work_items
            .into_iter()
            .find(|w| w.title == title)
            .ok_or_else(|| anyhow::anyhow!("work item not created"))
    }

    async fn edit(&self, id: WorkItemId, values: Value) -> Result<ProjectSnapshot> {
        Ok(update_work_item(
            self.state.clone(),
            owner(),
            Path((self.id, id)),
            body(values)?,
        )
        .await?
        .0
        .snapshot)
    }

    async fn sign(&self, id: WorkItemId) -> Result<ProjectSnapshot> {
        self.edit(
            id,
            json!({"status":"verified", "manual_signoff":"Accepted"}),
        )
        .await
    }

    async fn evidence(&self, id: WorkItemId, status: &str) -> Result<ProjectSnapshot> {
        Ok(add_work_item_evidence(
            self.state.clone(),
            owner(),
            Path((self.id, id)),
            body(evidence(status))?,
        )
        .await?
        .0
        .snapshot)
    }

    async fn decision(&self, item: WorkItemId) -> Result<(veon_protocol::RoomId, DecisionId)> {
        let Json(room) =
            create_work_item_room(self.state.clone(), owner(), Path((self.id, item))).await?;
        let id = room.room.id;
        let Json(draft) = upsert_decision_draft(
            self.state.clone(),
            owner(),
            Path(id),
            body(json!({"title":"Decision","content":"Approved"}))?,
        )
        .await?;
        let _ = confirm_decision(
            self.state.clone(),
            owner(),
            Path((id, draft.id)),
            Bytes::new(),
        )
        .await?;
        Ok((id, draft.id))
    }

    async fn patch(&self, source: DecisionId, ops: Value) -> Result<ProjectSnapshot> {
        Ok(apply_roadmap_patch(
            self.state.clone(),
            owner(),
            Path(self.id),
            body(json!({"source_decision_id":source,"operations":ops}))?,
        )
        .await?
        .0
        .snapshot)
    }
}

fn evidence(status: &str) -> Value {
    json!({"kind":"test", "reference":"run", "summary":"Test result","verification_status":status})
}

fn rejected(result: Result<ProjectSnapshot>) {
    let err = result
        .err()
        .and_then(|err| err.downcast::<ServerError>().ok());
    assert!(
        matches!(err, Some(ServerError::InvalidPayload(_))),
        "{err:?}"
    );
}

#[tokio::test]
async fn review_checks_only_the_item_being_edited_and_rejects_stale_evidence() -> Result<()> {
    use veon_protocol::WorkItemReview;

    let project = Project::new().await?;
    let api = project.create("API", &[]).await?;
    let base = WorkItemReview::from(&api);
    let ui = project.create("UI", &[]).await?;
    project.sign(ui.id).await?;
    // Creating a task room and editing a different item do not invalidate this form.
    project.decision(api.id).await?;
    let changed = project
        .edit(
            api.id,
            json!({"expected_work_item":base,
        "target_outcome":"Cursor","acceptance_criteria":["A","B"],
        "depends_on_work_item_ids":[ui.id]}),
        )
        .await?;
    let current = &changed.work_items[0];
    assert!(current.task_room_id.is_some());
    let review = WorkItemReview::from(current);
    let path = (project.id, api.id);
    let proof = |seen: &WorkItemReview| {
        body(json!({
            "expected_work_item":seen, "kind":"test", "reference":"private command", "summary":"Passed"
        }))
    };
    let stale =
        add_work_item_evidence(project.state.clone(), owner(), Path(path), proof(&base)?).await;
    assert!(matches!(stale, Err(ServerError::Conflict(_))));
    for data in [
        json!({"expected_work_item":base, "title":"Old", "target_outcome":"API"}),
        json!({"expected_work_item":base, "status":"verified", "manual_signoff":"Accepted"}),
    ] {
        let err = project
            .edit(api.id, data)
            .await
            .err()
            .and_then(|e| e.downcast::<ServerError>().ok());
        assert!(matches!(err, Some(ServerError::Conflict(_))));
    }
    assert_eq!(project.snapshot().await?.work_items, changed.work_items);
    project
        .edit(api.id, json!({"acceptance_criteria":["B"," A ","A"]}))
        .await?;
    let Json(saved) =
        add_work_item_evidence(project.state.clone(), owner(), Path(path), proof(&review)?).await?;
    let after = WorkItemReview::from(&saved.snapshot.work_items[0]);
    assert_eq!(after.evidence.len(), 1);
    assert!(!serde_json::to_string(&after)?.contains("private command"));
    let repeat =
        add_work_item_evidence(project.state.clone(), owner(), Path(path), proof(&review)?).await;
    assert!(matches!(repeat, Err(ServerError::Conflict(_))));
    let stale = update_work_item(
        project.state.clone(),
        owner(),
        Path(path),
        body(json!({
            "status":"verified","expected_work_item":review
        }))?,
    )
    .await;
    assert!(matches!(stale, Err(ServerError::Conflict(_))));
    let signed = project
        .edit(
            api.id,
            json!({"status":"verified","expected_work_item":after}),
        )
        .await?;
    assert_eq!(signed.work_items[0].verification_evidences.len(), 1);
    assert_eq!(signed.work_items[0].status, WorkItemStatus::Verified);
    Ok(())
}

#[tokio::test]
async fn prerequisites_gate_progress_and_receipts_but_keep_negative_reports() -> Result<()> {
    let project = Project::new().await?;
    let api = project.create("API", &[]).await?.id;
    let ui = project.create("UI", &[api]).await?.id;
    project.evidence(api, "verified").await?;
    for status in ["ready", "cancelled"] {
        project.edit(api, json!({"status":status})).await?;
        for target in ["in_progress", "in_review"] {
            rejected(project.edit(ui, json!({"status":target})).await);
        }
        rejected(project.sign(ui).await);
        rejected(project.evidence(ui, "verified").await);
    }
    assert_eq!(
        project.snapshot().await?.work_items[1]
            .verification_evidences
            .len(),
        0
    );
    project.evidence(ui, "failed").await?;
    project.evidence(ui, "pending").await?;
    rejected(project.sign(api).await);
    project.edit(api, json!({"status":"in_review"})).await?;
    rejected(project.sign(ui).await);
    project.sign(api).await?;
    project.edit(ui, json!({"status":"in_progress"})).await?;
    project.edit(ui, json!({"status":"in_review"})).await?;
    project.sign(ui).await?;
    let failed = project.evidence(api, "failed").await?;
    assert_eq!(failed.work_items[1].status, WorkItemStatus::InReview);
    rejected(project.sign(ui).await);
    project.sign(api).await?;
    rejected(project.edit(ui, json!({"status":"verified"})).await);
    project.sign(ui).await?;
    Ok(())
}

#[tokio::test]
async fn transitive_review_preserves_explicit_blocks_and_cancellations() -> Result<()> {
    let project = Project::new().await?;
    let mut previous = Vec::new();
    for title in ["API", "UI", "Publish"] {
        let item = project.create(title, &previous).await?;
        project.sign(item.id).await?;
        previous = vec![item.id];
    }
    let blocked = project.create("Blocked", &previous).await?.id;
    project.evidence(blocked, "verified").await?;
    project
        .edit(
            blocked,
            json!({"status":"blocked","blocked_reason":"Waiting for permission"}),
        )
        .await?;
    let cancelled = project.create("Cancelled", &previous).await?.id;
    project.evidence(cancelled, "verified").await?;
    project
        .edit(cancelled, json!({"status":"cancelled"}))
        .await?;
    let mut old = project.snapshot().await?;
    let api = old.work_items[0].id;
    old.work_items[0].verification_evidences[0]
        .reference
        .clear();
    assert!(!Prerequisites::new(&old.work_items).accepted(previous[0]));
    old.work_items[0].status = WorkItemStatus::Cancelled;
    old.project.status = veon_protocol::ProjectStatus::Completed;
    assert!(crate::project_lifecycle::validate_project(&old).is_err());

    let changed = project
        .edit(api, json!({"target_outcome":"New contract"}))
        .await?;
    let items = changed.work_items;
    for item in &items[..3] {
        assert_eq!(item.status, WorkItemStatus::InReview);
    }
    assert_eq!(items[3].status, WorkItemStatus::Blocked);
    assert_eq!(
        items[3].blocked_reason.as_deref(),
        Some("Waiting for permission")
    );
    assert_eq!(items[4].status, WorkItemStatus::Cancelled);
    for item in &items {
        assert_eq!(
            item.verification_evidences[0].verification_status,
            VerificationStatus::Pending
        );
    }
    project
        .edit(
            items[1].id,
            json!({"status":"in_review","title":"Still waiting"}),
        )
        .await?;
    rejected(project.sign(items[2].id).await);
    Ok(())
}

#[tokio::test]
async fn changing_prerequisites_requires_a_fresh_review_but_reordering_does_not() -> Result<()> {
    let project = Project::new().await?;
    let a = project.create("A", &[]).await?.id;
    let b = project.create("B", &[]).await?.id;
    let c = project.create("C", &[]).await?.id;
    project.edit(c, json!({"status":"in_progress"})).await?;
    rejected(
        project
            .edit(c, json!({"depends_on_work_item_ids":[a]}))
            .await,
    );
    project.sign(a).await?;
    project.sign(b).await?;
    rejected(project.edit(c,json!({"status":"verified", "manual_signoff":"Signed", "depends_on_work_item_ids":[a,b]})).await);
    project
        .edit(c, json!({"depends_on_work_item_ids":[a,b]}))
        .await?;
    project.sign(c).await?;
    let reordered = project
        .edit(c, json!({"depends_on_work_item_ids":[b,a]}))
        .await?;
    assert_eq!(reordered.work_items[2].status, WorkItemStatus::Verified);
    let changed = project
        .edit(c, json!({"depends_on_work_item_ids":[b]}))
        .await?;
    assert_eq!(changed.work_items[2].status, WorkItemStatus::InReview);
    rejected(project.edit(c, json!({"status":"verified"})).await);
    Ok(())
}

#[tokio::test]
async fn patch_checks_the_actual_selection_and_rollback_replays_the_review_cascade() -> Result<()> {
    let project = Project::new().await?;
    let api = project.create("API", &[]).await?.id;
    let (_, source) = project.decision(api).await?;
    let release = project.create("Publish", &[]).await?.id;
    project
        .edit(release, json!({"status":"in_progress"}))
        .await?;
    let ui = project.create("UI", &[api]).await?;
    let mut client = ui.clone();
    client.id = WorkItemId::new();
    client.status = WorkItemStatus::InProgress;
    let create = json!({"CreateWorkItem":client});
    let attach =
        json!({"UpdateDependencies":{"work_item_id":release,"depends_on_work_item_ids":[api]}});
    let close = |id, cancelled| json!({"CloseOrCancelWorkItem":{"work_item_id":id,"cancelled":cancelled,"reason":"Review"}});
    project.evidence(api, "verified").await?;
    rejected(project.patch(source, json!([create])).await);
    rejected(project.patch(source, json!([attach])).await);
    assert_eq!(project.snapshot().await?.patches.len(), 0);
    project
        .patch(source, json!([create, attach, close(api, false)]))
        .await?;
    project.evidence(ui.id, "verified").await?;
    rejected(
        project
            .patch(source, json!([close(ui.id, false), close(api, true)]))
            .await,
    );
    project.patch(source, json!([close(ui.id, false)])).await?;
    let changed = project.patch(source, json!([close(api, true)])).await?;
    assert_eq!(changed.work_items[2].status, WorkItemStatus::InReview);
    let patch = changed.patches[2].id;
    let Json(restored) =
        rollback_roadmap_patch(project.state, owner(), Path((project.id, patch))).await?;
    assert_eq!(
        restored.snapshot.work_items[2].status,
        WorkItemStatus::Verified
    );
    Ok(())
}

#[tokio::test]
async fn room_assessments_are_independent_but_invalid_receipts_cannot_be_reused() -> Result<()> {
    let project = Project::new().await?;
    let api = project.create("API", &[]).await?.id;
    let ui = project.create("UI", &[api]).await?.id;
    let path = project.decision(ui).await?;
    let Json(verified) = verify_decision(
        project.state.clone(),
        owner(),
        Path(path),
        body(json!({"evidences":[evidence("verified")]}))?,
    )
    .await?;
    assert_eq!(verified.verification_status, VerificationStatus::Verified);
    let snapshot = project.sign(api).await?;
    assert_eq!(
        snapshot.work_items[1].verification_evidences[0].verification_status,
        VerificationStatus::Pending
    );
    rejected(project.edit(ui, json!({"status":"verified"})).await);
    let _ = verify_decision(
        project.state.clone(),
        owner(),
        Path(path),
        body(json!({"evidences":[evidence("verified")]}))?,
    )
    .await?;
    project.edit(ui, json!({"status":"verified"})).await?;
    let path = project.decision(api).await?;
    let _ = verify_decision(
        project.state.clone(),
        owner(),
        Path(path),
        body(json!({"evidences":[evidence("failed")]}))?,
    )
    .await?;
    assert_eq!(
        project.snapshot().await?.work_items[1].status,
        WorkItemStatus::InReview
    );
    Ok(())
}

impl Project {
    async fn assess(
        &self,
        room: veon_protocol::RoomId,
        decision: DecisionId,
        status: &str,
    ) -> Result<veon_protocol::DecisionRecord> {
        Ok(verify_decision(
            self.state.clone(),
            owner(),
            Path((room, decision)),
            body(json!({"evidences":[evidence(status)]}))?,
        )
        .await?
        .0)
    }

    async fn revise(
        &self,
        room: veon_protocol::RoomId,
        previous: DecisionId,
    ) -> Result<DecisionId> {
        let Json(draft) = upsert_decision_draft(
            self.state.clone(),
            owner(),
            Path(room),
            body(json!({"content":"Revised terms", "supersedes_decision_id":previous}))?,
        )
        .await?;
        let _ = confirm_decision(
            self.state.clone(),
            owner(),
            Path((room, draft.id)),
            Bytes::new(),
        )
        .await?;
        Ok(draft.id)
    }
}

#[tokio::test]
async fn assessing_new_room_terms_neither_adopts_nor_invalidates_an_unreviewed_revision()
-> Result<()> {
    let project = Project::new().await?;
    let api = project.create("API", &[]).await?.id;
    let ui = project.create("UI", &[api]).await?.id;
    let (room, first) = project.decision(api).await?;
    project.assess(room, first, "verified").await?;
    project.edit(api, json!({"status":"verified"})).await?;
    let before = project.sign(ui).await?;
    assert_eq!(before.work_items[0].linked_decision_ids, vec![first]);

    let second = project.revise(room, first).await?;
    for status in ["verified", "failed", "pending"] {
        let assessment = project.assess(room, second, status).await?;
        assert_eq!(json!(assessment.verification_status), status);
        assert_eq!(project.snapshot().await?.work_items, before.work_items);
    }
    let third = project.revise(room, second).await?;
    project.assess(room, third, "verified").await?;
    assert_eq!(project.snapshot().await?.work_items, before.work_items);

    let updated = project
        .patch(
            third,
            json!([{"UpdateWorkItemScope":{
                "work_item_id":api, "target_outcome":"API", "acceptance_criteria":[]
            }}]),
        )
        .await?;
    assert_eq!(updated.work_items[0].linked_decision_ids, vec![third]);
    for item in updated.work_items {
        assert_eq!(item.status, WorkItemStatus::InReview);
        assert_eq!(item.verification_evidences.len(), 1);
        assert_eq!(
            item.verification_evidences[0].verification_status,
            VerificationStatus::Pending
        );
    }
    rejected(project.edit(api, json!({"status":"verified"})).await);
    let assessment = project.assess(room, third, "verified").await?;
    let accepted = project.edit(api, json!({"status":"verified"})).await?;
    let receipts = &accepted.work_items[0].verification_evidences;
    assert_eq!(receipts.len(), 2);
    assert_eq!(receipts[1].id, assessment.evidences[1].id);
    assert_eq!(accepted.work_items[1].status, WorkItemStatus::InReview);
    Ok(())
}

#[tokio::test]
async fn cancelled_work_never_reopens_or_acquires_receipts_from_a_room_assessment() -> Result<()> {
    let project = Project::new().await?;
    let api = project.create("API", &[]).await?.id;
    let (room, decision) = project.decision(api).await?;
    let before = project.edit(api, json!({"status":"cancelled"})).await?;
    project.assess(room, decision, "verified").await?;
    assert_eq!(project.snapshot().await?.work_items, before.work_items);
    Ok(())
}
