use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result};
use reqwest::Client;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use veon_protocol::{
    ProjectResponse, ProjectSnapshot, RoomListResponse, RoomSnapshotPayload, WorkItemId,
    WorkItemStatus,
};
use veon_server::actor::RoomRegistry;
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};

struct TestServer {
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
}

impl TestServer {
    async fn start() -> Result<Self> {
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::new(),
            db: None,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, build_router(state)).await;
        });
        Ok(Self {
            addr,
            client: Client::new(),
            task,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: Value,
    ) -> Result<T> {
        Ok(self
            .client
            .post(self.url(path))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn patch<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: Value,
    ) -> Result<T> {
        Ok(self
            .client
            .patch(self.url(path))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn delete<T: serde::de::DeserializeOwned>(&self, path: &str, token: &str) -> Result<T> {
        Ok(self
            .client
            .delete(self.url(path))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn get<T: serde::de::DeserializeOwned>(&self, path: &str, token: &str) -> Result<T> {
        Ok(self
            .client
            .get(self.url(path))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
async fn project_roadmap_lifecycle_enforces_ownership_and_dependencies() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let other = "dev:zhou:Zhou";

    let created: ProjectResponse = server
        .post(
            "/api/v1/projects",
            owner,
            json!({"name": "Veon roadmap", "repository": "veon"}),
        )
        .await?;
    let project_id = created.snapshot.project.id;

    let denied = server
        .client
        .get(server.url(&format!("/api/v1/projects/{project_id}")))
        .bearer_auth(other)
        .send()
        .await?;
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);

    let milestone: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/milestones"),
            owner,
            json!({"title": "Foundation", "target_outcome": "Stable contracts"}),
        )
        .await?;
    let milestone_id = milestone.snapshot.milestones[0].id;

    let item: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items"),
            owner,
            json!({
                "title": "Project API",
                "target_outcome": "Expose roadmap lifecycle",
                "acceptance_criteria": ["ownership guard"],
                "milestone_id": milestone_id,
                "uncertainty": "low",
                "depends_on_work_item_ids": []
            }),
        )
        .await?;
    assert_eq!(item.snapshot.work_items[0].milestone_id, Some(milestone_id));
    assert_eq!(item.snapshot.work_items[0].status, WorkItemStatus::Backlog);

    let room: RoomSnapshotPayload = server
        .post(
            &format!(
                "/api/v1/projects/{project_id}/work-items/{}/room",
                item.snapshot.work_items[0].id
            ),
            owner,
            json!({}),
        )
        .await?;
    assert_eq!(room.room.title, "Veon roadmap · Project API");
    assert_eq!(room.participants.len(), 1);

    let invalid_dependency_id = WorkItemId::new();
    let invalid_dependency = server
        .client
        .post(server.url(&format!("/api/v1/projects/{project_id}/work-items")))
        .bearer_auth(owner)
        .json(&json!({
            "title": "Invalid dependency",
            "target_outcome": "Rejected",
            "uncertainty": "medium",
            "depends_on_work_item_ids": [invalid_dependency_id]
        }))
        .send()
        .await?;
    assert_eq!(
        invalid_dependency.status(),
        reqwest::StatusCode::BAD_REQUEST
    );

    let snapshot: ProjectSnapshot = server
        .get(&format!("/api/v1/projects/{project_id}"), owner)
        .await
        .map(|response: ProjectResponse| response.snapshot)?;
    assert_eq!(snapshot.milestones[0].id, milestone_id);
    assert_eq!(snapshot.work_items.len(), 1);
    assert_eq!(snapshot.work_items[0].task_room_id, Some(room.room.id));
    assert_eq!(room.room.project_id, Some(project_id));
    assert_eq!(room.room.work_item_id, Some(snapshot.work_items[0].id));
    Ok(())
}

#[tokio::test]
async fn project_links_and_unlinks_existing_rooms() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let other = "dev:zhou:Zhou";

    let core_project: ProjectResponse = server
        .post(
            "/api/v1/projects",
            owner,
            json!({"name": "Veon Core", "repository": "OverlapLabs/Veon"}),
        )
        .await?;
    let core_project_id = core_project.snapshot.project.id;

    let docs_project: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Veon Docs"}))
        .await?;
    let docs_project_id = docs_project.snapshot.project.id;

    let item_resp: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{core_project_id}/work-items"),
            owner,
            json!({
                "title": "Link existing rooms",
                "target_outcome": "Existing group chats can attach to projects",
                "uncertainty": "low"
            }),
        )
        .await?;
    let work_item_id = item_resp.snapshot.work_items[0].id;

    let existing_room: RoomSnapshotPayload = server
        .post(
            "/api/v1/rooms",
            owner,
            json!({"title": "架构讨论群", "mode": "persistent", "default_turn_limit": 2}),
        )
        .await?;
    assert_eq!(existing_room.room.project_id, None);
    assert_eq!(existing_room.room.work_item_id, None);

    let forbidden = server
        .client
        .post(server.url(&format!("/api/v1/projects/{core_project_id}/rooms")))
        .bearer_auth(other)
        .json(&json!({"room_id": existing_room.room.id}))
        .send()
        .await?;
    assert_eq!(forbidden.status(), reqwest::StatusCode::FORBIDDEN);

    let linked: RoomSnapshotPayload = server
        .post(
            &format!("/api/v1/projects/{core_project_id}/rooms"),
            owner,
            json!({"room_id": existing_room.room.id}),
        )
        .await?;
    assert_eq!(linked.room.project_id, Some(core_project_id));
    assert_eq!(linked.room.work_item_id, None);

    let listed_rooms: RoomListResponse = server.get("/api/v1/rooms", owner).await?;
    let listed = listed_rooms
        .rooms
        .iter()
        .find(|r| r.id == existing_room.room.id);
    assert_eq!(listed.and_then(|r| r.project_id), Some(core_project_id));

    let linked_wi: RoomSnapshotPayload = server
        .post(
            &format!("/api/v1/projects/{core_project_id}/work-items/{work_item_id}/room/link"),
            owner,
            json!({"room_id": existing_room.room.id}),
        )
        .await?;
    assert_eq!(linked_wi.room.project_id, Some(core_project_id));
    assert_eq!(linked_wi.room.work_item_id, Some(work_item_id));

    let moved: RoomSnapshotPayload = server
        .post(
            &format!("/api/v1/projects/{docs_project_id}/rooms"),
            owner,
            json!({"room_id": existing_room.room.id}),
        )
        .await?;
    assert_eq!(moved.room.project_id, Some(docs_project_id));
    assert_eq!(moved.room.work_item_id, None);

    let refreshed_core: ProjectResponse = server
        .get(&format!("/api/v1/projects/{core_project_id}"), owner)
        .await?;
    assert_eq!(refreshed_core.snapshot.work_items[0].task_room_id, None);

    let unlinked: RoomSnapshotPayload = server
        .delete(
            &format!(
                "/api/v1/projects/{docs_project_id}/rooms/{}",
                existing_room.room.id
            ),
            owner,
        )
        .await?;
    assert_eq!(unlinked.room.project_id, None);
    assert_eq!(unlinked.room.work_item_id, None);
    Ok(())
}

#[tokio::test]
async fn a_stale_room_link_cannot_replace_a_task_or_expand_the_shared_contract() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let first: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"A"}))
        .await?;
    let second: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"B"}))
        .await?;
    let source = first.snapshot.project.id;
    let target = second.snapshot.project.id;
    let contract = create_confirmed_upstream_decision(&server, owner, source).await?;
    let room = contract.room_id;
    let project_url = format!("/api/v1/projects/{target}");
    let tasks: ProjectResponse = server
        .post(
            &format!("{project_url}/work-items"),
            owner,
            json!({"title":"Cursor", "target_outcome":"Pages"}),
        )
        .await?;
    let id = tasks.snapshot.work_items[0].id;
    let task_url = format!("{project_url}/work-items/{id}/room");
    let existing: RoomSnapshotPayload = server.post(&task_url, owner, json!({})).await?;
    let old = existing.room.id;
    let post_link = |path: &str, review: Value| {
        server
            .client
            .post(server.url(path))
            .bearer_auth(owner)
            .json(&json!({"room_id": room, "expected_link": review}))
            .send()
    };
    let project_link = format!("{project_url}/rooms");
    let task_link = format!("{task_url}/link");
    let conflict = reqwest::StatusCode::CONFLICT;
    for (endpoint, review) in [
        (
            &project_link,
            json!({"project_id":source,"published_decision_ids":[]}),
        ),
        (
            &project_link,
            json!({"project_id":null,"published_decision_ids":[contract.id]}),
        ),
        (
            &task_link,
            json!({"project_id":source,"target_room_id":old,"published_decision_ids":[]}),
        ),
        (
            &task_link,
            json!({"project_id":source,"target_room_id":null,"published_decision_ids":[contract.id]}),
        ),
    ] {
        assert_eq!(post_link(endpoint, review).await?.status(), conflict);
    }
    let untouched: RoomSnapshotPayload =
        server.get(&format!("/api/v1/rooms/{room}"), owner).await?;
    assert_eq!(untouched.room.project_id, Some(source));
    let review =
        json!({"project_id":source,"target_room_id":old,"published_decision_ids":[contract.id]});
    let linked: RoomSnapshotPayload = post_link(&task_link, review)
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(linked.room.work_item_id, Some(id));
    for path in [
        format!("{task_url}?expected_room_id={old}&expected_work_item_id={id}"),
        format!("{project_link}/{room}?expected_room_id={room}"),
    ] {
        let stale = server
            .client
            .delete(server.url(&path))
            .bearer_auth(owner)
            .send()
            .await?;
        assert_eq!(stale.status(), conflict);
    }
    let current: ProjectResponse = server.get(&project_url, owner).await?;
    assert_eq!(current.snapshot.work_items[0].task_room_id, Some(room));
    let unbound: ProjectResponse = server
        .delete(
            &format!("{task_url}?expected_room_id={room}&expected_work_item_id={id}"),
            owner,
        )
        .await?;
    assert_eq!(unbound.snapshot.work_items[0].task_room_id, None);
    let independent: RoomSnapshotPayload = server
        .delete(
            &format!("{project_link}/{room}?expected_room_id={room}"),
            owner,
        )
        .await?;
    assert_eq!(independent.room.project_id, None);
    Ok(())
}

#[tokio::test]
async fn only_one_concurrent_move_can_claim_the_reviewed_room() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let room: RoomSnapshotPayload = server
        .post("/api/v1/rooms", owner, json!({"title":"Quick"}))
        .await?;
    let mut destinations = Vec::new();
    for title in ["A", "B"] {
        let project: ProjectResponse = server
            .post("/api/v1/projects", owner, json!({"name":title}))
            .await?;
        destinations.push(project.snapshot.project.id);
    }
    let link = |project| {
        server.client.post(server.url(&format!("/api/v1/projects/{project}/rooms")))
        .bearer_auth(owner)
        .json(&json!({"room_id":room.room.id,"expected_link":{"project_id":null, "published_decision_ids":[]}}))
        .send()
    };
    let (a, b) = tokio::try_join!(link(destinations[0]), link(destinations[1]))?;
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 409]);
    Ok(())
}

#[tokio::test]
async fn work_item_update_edits_fields_status_and_milestone() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";

    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Veon Roadmap"}))
        .await?;
    let project_id = created.snapshot.project.id;

    let milestone_resp: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/milestones"),
            owner,
            json!({"title": "M1", "target_outcome": "Deliver editable work items"}),
        )
        .await?;
    let milestone_id = milestone_resp.snapshot.milestones[0].id;

    let item_resp: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items"),
            owner,
            json!({
                "title": "Initial ticket",
                "target_outcome": "Initial outcome",
                "milestone_id": milestone_id,
                "uncertainty": "low"
            }),
        )
        .await?;
    let work_item_id = item_resp.snapshot.work_items[0].id;

    let updated: ProjectResponse = server
        .patch(
            &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}"),
            owner,
            json!({
                "title": "Updated ticket",
                "target_outcome": "Visible in both chat and project views",
                "status": "in_progress"
            }),
        )
        .await?;
    let wi = &updated.snapshot.work_items[0];
    assert_eq!(wi.title, "Updated ticket");
    assert_eq!(wi.target_outcome, "Visible in both chat and project views");
    assert_eq!(wi.status, WorkItemStatus::InProgress);
    assert_eq!(wi.milestone_id, Some(milestone_id));

    // Verified transition MUST be rejected without verified evidence.
    let unverified_reject = server
        .client
        .patch(server.url(&format!(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}"
        )))
        .bearer_auth(owner)
        .json(&json!({"clear_milestone": true, "status": "verified"}))
        .send()
        .await?;
    assert_eq!(unverified_reject.status(), reqwest::StatusCode::BAD_REQUEST);

    // Attach verified evidence, then verify work item cleanly.
    let with_evidence: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}/evidences"),
            owner,
            json!({
                "kind": "test_pass",
                "reference": "cargo test project_api",
                "summary": "All work item tests pass"
            }),
        )
        .await?;
    assert_eq!(
        with_evidence.snapshot.work_items[0]
            .verification_evidences
            .len(),
        1
    );

    let cleared: ProjectResponse = server
        .patch(
            &format!("/api/v1/projects/{project_id}/work-items/{work_item_id}"),
            owner,
            json!({"clear_milestone": true, "status": "verified"}),
        )
        .await?;
    assert_eq!(cleared.snapshot.work_items[0].milestone_id, None);
    assert_eq!(
        cleared.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );

    let bad = server
        .client
        .patch(server.url(&format!(
            "/api/v1/projects/{project_id}/work-items/{work_item_id}"
        )))
        .bearer_auth(owner)
        .json(&json!({"title": "   "}))
        .send()
        .await?;
    assert_eq!(bad.status(), reqwest::StatusCode::BAD_REQUEST);
    Ok(())
}

fn build_work_item_op(
    item_id: WorkItemId,
    project_id: veon_protocol::ProjectId,
    title: &str,
    outcome: &str,
    depends_on: &[WorkItemId],
) -> Value {
    json!({
        "CreateWorkItem": {
            "id": item_id,
            "project_id": project_id,
            "milestone_id": null,
            "title": title,
            "target_outcome": outcome,
            "acceptance_criteria": ["verified tests"],
            "status": "ready",
            "owner_user_id": null,
            "linked_decision_ids": [],
            "task_room_id": null,
            "depends_on_work_item_ids": depends_on,
            "deliverables": [],
            "verification_evidences": [],
            "effort_estimate": "1d",
            "uncertainty": "low"
        }
    })
}

async fn create_confirmed_upstream_decision(
    server: &TestServer,
    owner: &str,
    project_id: veon_protocol::ProjectId,
) -> Result<veon_protocol::DecisionRecord> {
    let upstream_room: RoomSnapshotPayload = server
        .post(
            "/api/v1/rooms",
            owner,
            json!({"title": "Architecture Alignment", "project_id": project_id}),
        )
        .await?;
    let draft: veon_protocol::DecisionRecord = server
        .post(
            &format!("/api/v1/rooms/{}/decisions/draft", upstream_room.room.id),
            owner,
            json!({
                "title": "Use cursor pagination",
                "content": "Expose next_cursor on feed API.",
                "referenced_files":["private path"],
                "rejected_options":[{"option":"offset","reason":"unstable order"}],
                "agent_actions":[{"title":"private task","expected_output":"private report"}],
                "ai_provenance":{"synthesizer":"local_agent","confidence":0.8,"diff_summary":"private trace"}
            }),
        )
        .await?;
    server
        .post(
            &format!(
                "/api/v1/rooms/{}/decisions/{}/confirm",
                upstream_room.room.id, draft.id
            ),
            owner,
            json!({}),
        )
        .await
}

async fn assert_source_room_access(
    server: &TestServer,
    source_room: veon_protocol::RoomId,
    guest: &str,
    owner: &str,
) -> Result<()> {
    let source_url = server.url(&format!("/api/v1/rooms/{source_room}"));
    let denied = server
        .client
        .get(&source_url)
        .bearer_auth(guest)
        .send()
        .await?;
    assert_eq!(denied.status(), reqwest::StatusCode::FORBIDDEN);
    let full = server
        .client
        .get(source_url)
        .bearer_auth(owner)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    assert!(full.contains("private test command") && full.contains("private path"));

    Ok(())
}

#[tokio::test]
async fn room_contracts_hide_private_fields_and_require_review_after_replacement() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let guest = "dev:chen:Chen";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Feed"}))
        .await?;
    let project_id = created.snapshot.project.id;
    let source = create_confirmed_upstream_decision(&server, owner, project_id).await?;
    let private = format!("/api/v1/rooms/{}/decisions", source.room_id);
    let draft: veon_protocol::DecisionRecord = server
        .post(
            &format!("{private}/draft"),
            owner,
            json!({"content":"private preliminary draft"}),
        )
        .await?;
    let _: veon_protocol::DecisionRecord = server
        .post(
            &format!("{private}/{}/verify", source.id),
            owner,
            json!({"evidences": [{
                "kind": "test_pass",
                "reference": "private test command",
                "summary": "private suite"
            }]}),
        )
        .await?;

    let item_id = WorkItemId::new();
    let private_message_id = veon_protocol::MessageId::new();
    let project: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/patches"),
            owner,
            json!({
                "source_decision_id": source.id,
                "ai_provenance": {
                    "synthesizer": "local_runner", "confidence": 0.8, "diff_summary": "Add work item",
                    "source_message_ids": [private_message_id], "evidence_refs": ["private path"]
                },
                "operations":[build_work_item_op(item_id, project_id,"Feed","Render feed",&[])]
            }),
        )
        .await?;
    assert_eq!(project.snapshot.decisions.len(), 1);
    let published = &project.snapshot.decisions[0];
    assert_eq!(published.id, source.id);
    assert_ne!(published.id, draft.id);
    assert_eq!(published.content, source.content);
    assert_eq!(published.rejected_options, source.rejected_options);
    assert_eq!(published.source_checkpoint_id, source.source_checkpoint_id);
    assert!(published.evidences.is_empty() && published.evidence_refs.is_empty());
    assert!(!serde_json::to_string(&project)?.contains("private"));

    let provenance = project.snapshot.patches[0]
        .ai_provenance
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("missing patch provenance"))?;
    assert_eq!(provenance.source_message_ids.len(), 0);
    assert_eq!(provenance.evidence_refs.len(), 0);
    assert_eq!(provenance.diff_summary, "Add work item");

    let room_path = format!("/api/v1/projects/{project_id}/work-items/{item_id}/room");
    let target: RoomSnapshotPayload = server.post(&room_path, owner, json!({})).await?;
    let target_path = format!("/api/v1/rooms/{}", target.room.id);
    let invite: veon_protocol::RoomInvite = server
        .post(&format!("{target_path}/invites"), owner, json!({}))
        .await?;
    let joined: RoomSnapshotPayload = server
        .post(
            "/api/v1/rooms/join",
            guest,
            json!({"invite_token":invite.invite_token}),
        )
        .await?;
    assert_eq!(joined.inherited_decisions, project.snapshot.decisions);
    assert!(!serde_json::to_string(&joined)?.contains("private"));
    assert_source_room_access(&server, source.room_id, guest, owner).await?;

    let amendment: veon_protocol::DecisionRecord = server
        .post(&format!("{private}/{}/amend", source.id), owner, json!({}))
        .await?;
    let _: veon_protocol::DecisionRecord = server
        .post(
            &format!("{private}/{}/confirm", amendment.id),
            owner,
            json!({}),
        )
        .await?;
    let updated: RoomSnapshotPayload = server.get(&target_path, guest).await?;
    assert_eq!(updated.inherited_decisions.len(), 0);
    let review = updated
        .checkpoints
        .iter()
        .find(|cp| cp.kind == veon_protocol::CheckpointKind::Blocked)
        .ok_or_else(|| anyhow::anyhow!("missing review after upstream replacement"))?;
    assert_eq!(review.upstream_review_for, Some(source.id));
    assert!(!review.summary.contains(&source.id.to_string()));
    let reopened: RoomSnapshotPayload = server.post(&room_path, owner, json!({})).await?;
    assert_eq!(reopened.checkpoints, updated.checkpoints);
    assert_eq!(reopened.inherited_decisions.len(), 0);

    assert_linked_revision(&server, &amendment, project_id, item_id, &target_path).await
}

async fn assert_linked_revision(
    server: &TestServer,
    amendment: &veon_protocol::DecisionRecord,
    project_id: veon_protocol::ProjectId,
    item_id: WorkItemId,
    target_path: &str,
) -> Result<()> {
    let owner = "dev:lin:Lin";
    let guest = "dev:chen:Chen";
    let before: RoomSnapshotPayload = server.get(target_path, guest).await?;
    let automatic = before
        .checkpoints
        .iter()
        .find(|cp| cp.upstream_review_for.is_some())
        .context("missing upstream review")?;
    // Even copying a system-generated title and summary must produce an independent manual pin.
    let manual: veon_protocol::Checkpoint = server
        .post(
            &format!("{target_path}/checkpoints"),
            guest,
            json!({"kind":"blocked", "title":automatic.title, "summary":automatic.summary,
               "upstream_review_for":automatic.upstream_review_for}),
        )
        .await?;
    assert!(manual.upstream_review_for.is_none());
    // v2 was confirmed but never applied to the v1 work item. Applying
    // v3 must replace v1 without creating a duplicate or inheriting v2.
    let decisions = format!("/api/v1/rooms/{}/decisions", amendment.room_id);
    let next: veon_protocol::DecisionRecord = server
        .post(
            &format!("{decisions}/{}/amend", amendment.id),
            owner,
            json!({}),
        )
        .await?;
    let amendment: veon_protocol::DecisionRecord = server
        .post(
            &format!("{decisions}/{}/confirm", next.id),
            owner,
            json!({}),
        )
        .await?;
    let revised: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/patches"),
            owner,
            json!({
                "source_decision_id": amendment.id,
                "operations": [{"UpdateWorkItemScope": {
                    "work_item_id": item_id, "target_outcome": "Render feed",
                    "acceptance_criteria": ["verified tests"]
                }}]
            }),
        )
        .await?;
    assert_eq!(revised.snapshot.work_items.len(), 1);
    assert_eq!(
        revised.snapshot.work_items[0].linked_decision_ids,
        vec![amendment.id]
    );
    let live: RoomSnapshotPayload = server.get(target_path, guest).await?;
    assert_eq!(live.inherited_decisions.len(), 1);
    assert_eq!(live.inherited_decisions[0].id, amendment.id);
    let closed = live
        .checkpoints
        .iter()
        .find(|cp| cp.id == automatic.id)
        .context("missing history")?;
    assert!(closed.resolved_at.is_some());
    assert_eq!(
        live.checkpoints
            .iter()
            .filter(
                |cp| cp.kind == veon_protocol::CheckpointKind::Blocked && cp.resolved_at.is_none()
            )
            .collect::<Vec<_>>(),
        [&manual]
    );

    let patch_id = revised
        .snapshot
        .patches
        .last()
        .context("missing revision")?
        .id;
    let _: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/patches/{patch_id}/rollback"),
            owner,
            json!({}),
        )
        .await?;
    let rolled_back: RoomSnapshotPayload = server.get(target_path, guest).await?;
    assert_eq!(rolled_back.inherited_decisions.len(), 0);
    let active: Vec<_> = rolled_back
        .checkpoints
        .iter()
        .filter(|cp| cp.upstream_review_for.is_some())
        .collect();
    assert_eq!(active.len(), 1);
    assert_ne!(active[0].id, automatic.id);
    assert!(active[0].resolved_at.is_none());
    assert_eq!(active[0].upstream_review_for, automatic.upstream_review_for);
    Ok(())
}

#[tokio::test]
async fn partial_roadmap_selection_requires_a_complete_graph_before_any_writes() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Review"}))
        .await?;
    let id = created.snapshot.project.id;
    let decision = create_confirmed_upstream_decision(&server, owner, id).await?;
    let project = format!("/api/v1/projects/{id}");
    let path = format!("{project}/patches");
    let milestone_id = veon_protocol::MilestoneId::new();
    let milestone = json!({"CreateMilestone":{
        "id":milestone_id, "project_id":id, "title":"Feed", "target_outcome":"Browse pages",
        "created_at":chrono::Utc::now()
    }});
    let upstream = WorkItemId::new();
    let backend = build_work_item_op(upstream, id, "API", "Serve pages", &[]);
    let mut ui = build_work_item_op(WorkItemId::new(), id, "UI", "Render pages", &[upstream]);
    ui["CreateWorkItem"]["milestone_id"] = json!(milestone_id);
    let mut repeated_dep = ui.clone();
    repeated_dep["CreateWorkItem"]["depends_on_work_item_ids"] = json!([upstream, upstream]);
    for operations in [
        json!([backend, ui]),
        json!([milestone, ui]),
        json!([milestone, backend, repeated_dep]),
        json!([milestone, milestone]),
        json!([backend, backend]),
    ] {
        let response = server
            .client
            .post(server.url(&path))
            .bearer_auth(owner)
            .json(&json!({"source_decision_id":decision.id,"operations":operations}))
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    let unchanged: ProjectResponse = server.get(&project, owner).await?;
    assert_eq!(unchanged.snapshot.milestones.len(), 0);
    assert_eq!(unchanged.snapshot.work_items.len(), 0);
    assert_eq!(unchanged.snapshot.patches.len(), 0);

    // The reviewer can apply an independent subset first, then use those
    // existing items and milestones to satisfy another selection.
    for operations in [json!([milestone, backend]), json!([ui])] {
        let _: ProjectResponse = server
            .post(
                &path,
                owner,
                json!({
                    "source_decision_id":decision.id,"operations":operations
                }),
            )
            .await?;
    }
    let applied: ProjectResponse = server.get(&project, owner).await?;
    assert_eq!(applied.snapshot.work_items.len(), 2);
    assert_eq!(
        applied.snapshot.work_items[1].milestone_id,
        Some(milestone_id)
    );
    assert_eq!(
        applied.snapshot.work_items[1].depends_on_work_item_ids,
        vec![upstream]
    );
    Ok(())
}

#[tokio::test]
async fn roadmap_contracts_require_project_membership_and_authorized_room_links() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let other = "dev:zhou:Zhou";
    let project: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Feed"}))
        .await?;
    let id = project.snapshot.project.id;
    let private: ProjectResponse = server
        .post("/api/v1/projects", other, json!({"name":"Private"}))
        .await?;
    let foreign =
        create_confirmed_upstream_decision(&server, other, private.snapshot.project.id).await?;
    let source = create_confirmed_upstream_decision(&server, owner, id).await?;
    let unauthorized = server
        .client
        .post(server.url("/api/v1/rooms"))
        .bearer_auth(other)
        .json(&json!({"title":"Room","project_id":id}))
        .send()
        .await?;
    assert_eq!(unauthorized.status(), reqwest::StatusCode::FORBIDDEN);
    let item = build_work_item_op(WorkItemId::new(), id, "Feed", "Render feed", &[]);
    let mut linked = item.clone();
    linked["CreateWorkItem"]["linked_decision_ids"] = json!([foreign.id]);
    let mut room = item.clone();
    room["CreateWorkItem"]["task_room_id"] = json!(foreign.room_id);
    for (source_id, op) in [(foreign.id, item), (source.id, linked), (source.id, room)] {
        let response = server
            .client
            .post(server.url(&format!("/api/v1/projects/{id}/patches")))
            .bearer_auth(owner)
            .json(&json!({"source_decision_id":source_id,"operations":[op]}))
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    let unchanged: ProjectResponse = server.get(&format!("/api/v1/projects/{id}"), owner).await?;
    assert_eq!(unchanged.snapshot.work_items.len(), 0);
    Ok(())
}

#[tokio::test]
async fn roadmap_patch_rollback_cycle_guard_and_upstream_inheritance() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";

    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Veon v2"}))
        .await?;
    let project_id = created.snapshot.project.id;
    let confirmed = create_confirmed_upstream_decision(&server, owner, project_id).await?;

    let project_with_ledger: ProjectResponse = server
        .get(&format!("/api/v1/projects/{project_id}"), owner)
        .await?;
    assert!(
        project_with_ledger
            .snapshot
            .decisions
            .iter()
            .any(|d| d.id == confirmed.id)
    );

    let backend_item_id = WorkItemId::new();
    let desktop_item_id = WorkItemId::new();
    let patched: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/patches"),
            owner,
            json!({
                "source_decision_id": confirmed.id,
                "operations": [
                    build_work_item_op(backend_item_id, project_id, "Backend cursor API", "Serve next_cursor", &[]),
                    build_work_item_op(desktop_item_id, project_id, "Desktop infinite scroll", "Consume next_cursor", &[backend_item_id])
                ]
            }),
        )
        .await?;
    assert_eq!(patched.snapshot.work_items.len(), 2);
    assert!(
        patched.snapshot.work_items[0]
            .linked_decision_ids
            .contains(&confirmed.id)
    );
    let patch_id = patched.snapshot.patches[0].id;

    let cycle = server
        .client
        .patch(server.url(&format!(
            "/api/v1/projects/{project_id}/work-items/{backend_item_id}"
        )))
        .bearer_auth(owner)
        .json(&json!({"depends_on_work_item_ids": [desktop_item_id]}))
        .send()
        .await?;
    assert_eq!(cycle.status(), reqwest::StatusCode::BAD_REQUEST);

    let _ev: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items/{backend_item_id}/evidences"),
            owner,
            json!({
                "kind": "pr_merged",
                "reference": "PR #42",
                "summary": "Backend cursor API merged"
            }),
        )
        .await?;
    let downstream_room: RoomSnapshotPayload = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items/{desktop_item_id}/room"),
            owner,
            json!({}),
        )
        .await?;
    assert!(
        downstream_room
            .inherited_decisions
            .iter()
            .any(|d| d.id == confirmed.id)
    );
    assert_eq!(downstream_room.upstream_evidences.len(), 1);
    assert_eq!(downstream_room.upstream_evidences[0].reference, "");
    assert!(!serde_json::to_string(&downstream_room)?.contains("Backend cursor API merged"));
    assert_eq!(downstream_room.messages.len(), 0);
    assert_eq!(downstream_room.checkpoints.len(), 0);

    let response = server
        .client
        .post(server.url(&format!(
            "/api/v1/projects/{project_id}/patches/{patch_id}/rollback"
        )))
        .bearer_auth(owner)
        .json(&json!({}))
        .send()
        .await?;
    assert_eq!(response.status(), reqwest::StatusCode::CONFLICT);
    let retained: ProjectResponse = server
        .get(&format!("/api/v1/projects/{project_id}"), owner)
        .await?;
    assert_eq!(
        retained.snapshot.work_items[0].verification_evidences.len(),
        1
    );
    assert!(retained.snapshot.patches[0].rolled_back_at.is_none());
    Ok(())
}

#[tokio::test]
async fn rollback_respects_newer_patches_and_preserves_live_room_bindings() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Rollback"}))
        .await?;
    let id = created.snapshot.project.id;
    let project = format!("/api/v1/projects/{id}");
    let path = format!("{project}/patches");
    let decision = create_confirmed_upstream_decision(&server, owner, id).await?;
    let item = WorkItemId::new();
    let first: ProjectResponse = server
        .post(
            &path,
            owner,
            json!({
                "source_decision_id":decision.id,
                "operations":[build_work_item_op(item,id,"Feed","Render feed",&[])]
            }),
        )
        .await?;
    let first_rollback = format!("{path}/{}/rollback", first.snapshot.patches[0].id);
    let second: ProjectResponse = server
        .post(
            &path,
            owner,
            json!({
                "source_decision_id":decision.id,
                "operations":[{"MarkBlocked":{"work_item_id":item,"reason":"API pending"}}]
            }),
        )
        .await?;
    let room: RoomSnapshotPayload = server
        .post(
            &format!("{project}/work-items/{item}/room"),
            owner,
            json!({}),
        )
        .await?;
    let denied = server
        .client
        .post(server.url(&first_rollback))
        .bearer_auth(owner)
        .json(&json!({}))
        .send()
        .await?;
    assert_eq!(denied.status(), reqwest::StatusCode::CONFLICT);

    let second_rollback = format!("{path}/{}/rollback", second.snapshot.patches[1].id);
    let restored: ProjectResponse = server.post(&second_rollback, owner, json!({})).await?;
    assert_eq!(
        restored.snapshot.work_items[0].status,
        WorkItemStatus::Ready
    );
    assert_eq!(
        restored.snapshot.work_items[0].task_room_id,
        Some(room.room.id)
    );
    let rolled_back: ProjectResponse = server.post(&first_rollback, owner, json!({})).await?;
    assert_eq!(rolled_back.snapshot.work_items.len(), 0);
    assert!(rolled_back.snapshot.patches[0].rolled_back_at.is_some());
    let detached: RoomSnapshotPayload = server
        .get(&format!("/api/v1/rooms/{}", room.room.id), owner)
        .await?;
    assert_eq!(detached.room.work_item_id, None);
    assert_eq!(detached.room.project_id, Some(id));
    assert_eq!(detached.inherited_decisions.len(), 0);
    assert_eq!(detached.upstream_evidences.len(), 0);
    Ok(())
}

#[tokio::test]
async fn rollback_never_overwrites_later_manual_edits_or_acceptance() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Edits"}))
        .await?;
    let id = created.snapshot.project.id;
    let project = format!("/api/v1/projects/{id}");
    let decision = create_confirmed_upstream_decision(&server, owner, id).await?;
    let item = WorkItemId::new();
    let initial: ProjectResponse = server
        .post(
            &format!("{project}/patches"),
            owner,
            json!({
                "source_decision_id": decision.id,
                "operations":[build_work_item_op(item,id,"Feed","Render feed",&[])]
            }),
        )
        .await?;
    let rollback = format!(
        "{project}/patches/{}/rollback",
        initial.snapshot.patches[0].id
    );
    let item_path = format!("{project}/work-items/{item}");
    for change in [
        json!({"title":"Revised feed"}),
        json!({"title":"Feed", "status":"verified", "manual_signoff":"Checked feed"}),
    ] {
        let edited: ProjectResponse = server.patch(&item_path, owner, change).await?;
        let denied = server
            .client
            .post(server.url(&rollback))
            .bearer_auth(owner)
            .json(&json!({}))
            .send()
            .await?;
        assert_eq!(denied.status(), reqwest::StatusCode::CONFLICT);
        let current: ProjectResponse = server.get(&project, owner).await?;
        assert_eq!(current.snapshot, edited.snapshot);
    }
    Ok(())
}

#[tokio::test]
async fn roadmap_patch_cannot_preverify_new_work_items() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Evidence"}))
        .await?;
    let project_id = created.snapshot.project.id;
    let decision = create_confirmed_upstream_decision(&server, owner, project_id).await?;
    let path = format!("/api/v1/projects/{project_id}/patches");
    let mut op = build_work_item_op(
        WorkItemId::new(),
        project_id,
        "Feed",
        "Serve next_cursor",
        &[],
    );
    op["CreateWorkItem"]["status"] = json!("verified");
    let mut request = json!({"source_decision_id": decision.id, "operations": [op]});
    let mut evidence = json!({
        "id": veon_protocol::EvidenceId::new(),
        "kind": "test_pass",
        "reference": "cargo test",
        "summary": "Cursor tests",
        "verification_status": "pending",
        "created_at": chrono::Utc::now()
    });
    for records in [json!([]), json!([evidence])] {
        request["operations"][0]["CreateWorkItem"]["verification_evidences"] = records;
        let response = server
            .client
            .post(server.url(&path))
            .bearer_auth(owner)
            .json(&request)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    evidence["verification_status"] = json!("verified");
    request["operations"][0]["CreateWorkItem"]["verification_evidences"] = json!([evidence]);
    for status in ["verified", "backlog"] {
        request["operations"][0]["CreateWorkItem"]["status"] = json!(status);
        let response = server
            .client
            .post(server.url(&path))
            .bearer_auth(owner)
            .json(&request)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    Ok(())
}

#[tokio::test]
async fn manual_acceptance_tracks_the_reviewer_and_applies_only_to_the_current_scope() -> Result<()>
{
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Manual review"}))
        .await?;
    let project_id = created.snapshot.project.id;
    let items = format!("/api/v1/projects/{project_id}/work-items");
    let initial: ProjectResponse = server
        .post(
            &items,
            owner,
            json!({
                "title": "Feed",
                "target_outcome": "Cursor pagination",
                "acceptance_criteria": ["Ordered", "No duplicates"]
            }),
        )
        .await?;
    let path = format!("{items}/{}", initial.snapshot.work_items[0].id);
    for invalid in [
        json!({"status":"verified", "manual_signoff":"   "}),
        json!({"status":"verified", "manual_signoff":"Looks good", "target_outcome":"Different"}),
    ] {
        let response = server
            .client
            .patch(server.url(&path))
            .bearer_auth(owner)
            .json(&invalid)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
    }
    let signoff = json!({"status":"verified","manual_signoff":"Checked two pages"});
    let accepted: ProjectResponse = server.patch(&path, owner, signoff.clone()).await?;
    let item = &accepted.snapshot.work_items[0];
    assert_eq!(item.status, WorkItemStatus::Verified);
    assert_eq!(item.verification_evidences.len(), 1);
    let record = &item.verification_evidences[0];
    assert_eq!(record.kind, "human_signoff");
    assert!(
        record
            .reference
            .contains(&created.snapshot.project.created_by.to_string())
    );
    assert_eq!(record.summary, "Checked two pages");
    let reordered: ProjectResponse = server
        .patch(
            &path,
            owner,
            json!({
                "title":"Updated name",
                "target_outcome":" Cursor pagination ",
                "acceptance_criteria":["No duplicates ", "", "Ordered", "Ordered"]
            }),
        )
        .await?;
    assert_eq!(
        reordered.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );

    let changed: ProjectResponse = server
        .patch(
            &path,
            owner,
            json!({
                "acceptance_criteria":["Ordered", "No duplicates", "No gaps"]
            }),
        )
        .await?;
    let changed_item = &changed.snapshot.work_items[0];
    assert_eq!(changed_item.status, WorkItemStatus::InReview);
    assert_eq!(changed_item.verification_evidences[0].id, record.id);
    assert_eq!(
        changed_item.verification_evidences[0].verification_status,
        veon_protocol::VerificationStatus::Pending
    );
    let stale = server
        .client
        .patch(server.url(&path))
        .bearer_auth(owner)
        .json(&json!({"status":"verified"}))
        .send()
        .await?;
    assert_eq!(stale.status(), reqwest::StatusCode::BAD_REQUEST);
    let renewed: ProjectResponse = server.patch(&path, owner, signoff).await?;
    assert_eq!(
        renewed.snapshot.work_items[0].verification_evidences.len(),
        2
    );
    assert_eq!(
        renewed.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );
    check_regression_requires_new_evidence(&server, &path, owner).await
}

async fn check_regression_requires_new_evidence(
    server: &TestServer,
    path: &str,
    owner: &str,
) -> Result<()> {
    let regressed: ProjectResponse = server.post(
        &format!("{path}/evidences"), owner,
        json!({"kind":"test", "reference":"cargo test", "summary":"Duplicates", "verification_status":"failed"}),
    ).await?;
    assert_eq!(
        regressed.snapshot.work_items[0].status,
        WorkItemStatus::InReview
    );
    let retry = server
        .client
        .patch(server.url(path))
        .bearer_auth(owner)
        .json(&json!({"status":"verified"}))
        .send()
        .await?;
    assert_eq!(retry.status(), reqwest::StatusCode::BAD_REQUEST);
    Ok(())
}

#[tokio::test]
async fn roadmap_scope_changes_require_fresh_acceptance_before_closing() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name": "Roadmap review"}))
        .await?;
    let project_id = created.snapshot.project.id;
    let decision = create_confirmed_upstream_decision(&server, owner, project_id).await?;
    let items = format!("/api/v1/projects/{project_id}/work-items");
    let patches = format!("/api/v1/projects/{project_id}/patches");
    let initial: ProjectResponse = server
        .post(
            &items,
            owner,
            json!({
                "title": "Feed",
                "target_outcome": "Cursor pagination"
            }),
        )
        .await?;
    let item_id = initial.snapshot.work_items[0].id;
    let item_path = format!("{items}/{item_id}");
    let _: ProjectResponse = server
        .patch(
            &item_path,
            owner,
            json!({"status":"verified","manual_signoff":"Initial review"}),
        )
        .await?;
    let changed: ProjectResponse = server
        .post(
            &patches,
            owner,
            json!({
                "source_decision_id": decision.id,
                "operations":[{"UpdateWorkItemScope":{
                    "work_item_id": item_id,
                    "target_outcome":"Reverse cursor pagination",
                    "acceptance_criteria":[]
                }}]
            }),
        )
        .await?;
    assert_eq!(
        changed.snapshot.work_items[0].status,
        WorkItemStatus::InReview
    );
    let close = json!({
        "source_decision_id": decision.id,
        "operations":[{"CloseOrCancelWorkItem":{
            "work_item_id": item_id,
            "reason": "Checked",
            "cancelled": false
        }}]
    });
    let stale = server
        .client
        .post(server.url(&patches))
        .bearer_auth(owner)
        .json(&close)
        .send()
        .await?;
    assert_eq!(stale.status(), reqwest::StatusCode::BAD_REQUEST);
    let _: ProjectResponse = server
        .post(
            &format!("{item_path}/evidences"),
            owner,
            json!({
                "kind":"test_pass","reference":"feed_test","summary":"Verified reverse order"
            }),
        )
        .await?;
    let accepted: ProjectResponse = server.post(&patches, owner, close).await?;
    assert_eq!(
        accepted.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );
    Ok(())
}

#[tokio::test]
async fn open_rooms_drop_withdrawn_dependencies_and_unlinked_contracts() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Feed"}))
        .await?;
    let id = created.snapshot.project.id;
    let project = format!("/api/v1/projects/{id}");
    let decision = create_confirmed_upstream_decision(&server, owner, id).await?;
    let upstream = WorkItemId::new();
    let _: ProjectResponse = server
        .post(
            &format!("{project}/patches"),
            owner,
            json!({
                "source_decision_id": decision.id,
                "operations":[build_work_item_op(upstream, id,"API","Serve pages",&[])]
            }),
        )
        .await?;
    let items: ProjectResponse = server
        .post(
            &format!("{project}/work-items"),
            owner,
            json!({
                "title":"UI", "target_outcome":"Show pages", "depends_on_work_item_ids":[upstream]
            }),
        )
        .await?;
    let target = format!("{project}/work-items/{}", items.snapshot.work_items[1].id);
    let room: RoomSnapshotPayload = server
        .post(&format!("{target}/room"), owner, json!({}))
        .await?;
    let path = format!("/api/v1/rooms/{}", room.room.id);
    assert_eq!(room.inherited_decisions.len(), 1);

    let _: ProjectResponse = server
        .patch(&target, owner, json!({"depends_on_work_item_ids":[]}))
        .await?;
    let removed: RoomSnapshotPayload = server.get(&path, owner).await?;
    assert_eq!(removed.inherited_decisions.len(), 0);

    let _: ProjectResponse = server
        .patch(
            &target,
            owner,
            json!({"depends_on_work_item_ids":[upstream]}),
        )
        .await?;
    let restored: RoomSnapshotPayload = server.get(&path, owner).await?;
    assert_eq!(restored.inherited_decisions.len(), 1);
    let _: ProjectResponse = server
        .patch(
            &format!("{project}/work-items/{upstream}"),
            owner,
            json!({"status":"verified","manual_signoff":"Reviewed"}),
        )
        .await?;
    let verified: RoomSnapshotPayload = server.get(&path, owner).await?;
    assert_eq!(verified.upstream_evidences.len(), 1);
    let _: ProjectResponse = server
        .patch(
            &format!("{project}/work-items/{upstream}"),
            owner,
            json!({"target_outcome":"Serve larger pages"}),
        )
        .await?;
    let pending: RoomSnapshotPayload = server.get(&path, owner).await?;
    assert_eq!(pending.upstream_evidences.len(), 0);

    let _: RoomSnapshotPayload = server
        .delete(&format!("{project}/rooms/{}", decision.room_id), owner)
        .await?;
    let unlinked: RoomSnapshotPayload = server.get(&path, owner).await?;
    assert_eq!(unlinked.inherited_decisions.len(), 0);
    Ok(())
}

#[tokio::test]
async fn cancelled_work_keeps_existing_rooms_but_rejects_both_create_paths() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let project: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Closed tasks"}))
        .await?;
    let id = project.snapshot.project.id;
    let items = format!("/api/v1/projects/{id}/work-items");
    let created: ProjectResponse = server
        .post(
            &items,
            owner,
            json!({"title":"Search","target_outcome":"Find messages"}),
        )
        .await?;
    let item = created.snapshot.work_items[0].id;
    let path = format!("{items}/{item}");
    let room = format!("{path}/room");
    let cancel = json!({"status":"cancelled"});
    let _: ProjectResponse = server.patch(&path, owner, cancel.clone()).await?;
    let body = json!({"title":"Search discussion","project_id":id,"work_item_id":item});
    for (url, payload) in [(room.as_str(), json!({})), ("/api/v1/rooms", body.clone())] {
        let response = server
            .client
            .post(server.url(url))
            .bearer_auth(owner)
            .json(&payload)
            .send()
            .await?;
        assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(response.text().await?.contains("工单已取消"));
    }
    let rooms: RoomListResponse = server.get("/api/v1/rooms", owner).await?;
    assert_eq!(rooms.rooms.len(), 0);
    let reopened: ProjectResponse = server
        .patch(&path, owner, json!({"status":"backlog"}))
        .await?;
    assert_eq!(reopened.snapshot.work_items[0].task_room_id, None);
    let initial: RoomSnapshotPayload = server.post(&room, owner, json!({})).await?;
    let _: ProjectResponse = server.patch(&path, owner, cancel).await?;
    let existing: RoomSnapshotPayload = server.post(&room, owner, json!({})).await?;
    let other: RoomSnapshotPayload = server.post("/api/v1/rooms", owner, body).await?;
    assert_eq!(existing.room, initial.room);
    assert_eq!(other.room, initial.room);
    Ok(())
}

#[tokio::test]
async fn cancelled_items_keep_history_but_need_reopening_before_review() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:lin:Lin";
    let created: ProjectResponse = server
        .post("/api/v1/projects", owner, json!({"name":"Backlog"}))
        .await?;
    let id = created.snapshot.project.id;
    let decision = create_confirmed_upstream_decision(&server, owner, id).await?;
    let project = format!("/api/v1/projects/{id}");
    let items = format!("{project}/work-items");
    let initial: ProjectResponse = server
        .post(
            &items,
            owner,
            json!({"title":"Search", "target_outcome":"Filter room messages"}),
        )
        .await?;
    let item = initial.snapshot.work_items[0].id;
    let path = format!("{items}/{item}");
    let note = json!({"status":"verified", "manual_signoff":"Filter verified"});
    let _: ProjectResponse = server.patch(&path, owner, note.clone()).await?;
    let previous: ProjectResponse = server
        .patch(&path, owner, json!({"status":"cancelled"}))
        .await?;
    let close =
        json!({"CloseOrCancelWorkItem":{"work_item_id":item, "cancelled":false, "reason":"Done"}});
    let block = json!({"MarkBlocked":{"work_item_id":item, "reason":"Need sign-off"}});
    let evidence = format!("{path}/evidences");
    let patches = format!("{project}/patches");
    let base = json!({"kind":"test_pass","summary":"Search", "reference":"test"});
    let mut failed = base.clone();
    failed["verification_status"] = json!("failed");
    for (request, body) in [
        (server.client.patch(server.url(&path)), note),
        (
            server.client.patch(server.url(&path)),
            json!({"status":"verified"}),
        ),
        (server.client.post(server.url(&evidence)), base),
        (server.client.post(server.url(&evidence)), failed),
        (
            server.client.post(server.url(&patches)),
            json!({"source_decision_id":decision.id,"operations":[close]}),
        ),
        (
            server.client.post(server.url(&patches)),
            json!({"source_decision_id":decision.id,"operations":[block,close]}),
        ),
    ] {
        let response = request.bearer_auth(owner).json(&body).send().await?;
        assert_eq!(
            response.status(),
            reqwest::StatusCode::BAD_REQUEST,
            "unexpected result for {body}"
        );
    }
    let current: ProjectResponse = server.get(&project, owner).await?;
    assert_eq!(current.snapshot.work_items, previous.snapshot.work_items);
    assert_eq!(current.snapshot.patches, previous.snapshot.patches);
    let _: ProjectResponse = server
        .patch(&path, owner, json!({"status":"in_review"}))
        .await?;
    let restored: ProjectResponse = server
        .patch(&path, owner, json!({"status":"verified"}))
        .await?;
    assert_eq!(
        restored.snapshot.work_items[0].status,
        WorkItemStatus::Verified
    );
    assert_eq!(
        restored.snapshot.work_items[0].verification_evidences.len(),
        1
    );
    Ok(())
}
