use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Result;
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
