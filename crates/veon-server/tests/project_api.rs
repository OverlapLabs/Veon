use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Result;
use reqwest::Client;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use veon_protocol::{
    ProjectResponse, ProjectSnapshot, RoomSnapshotPayload, WorkItemId, WorkItemStatus,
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
    Ok(())
}

#[tokio::test]
async fn existing_room_can_be_linked_to_a_work_item_and_updated() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:project-link:Project Link";

    let room: RoomSnapshotPayload = server
        .post(
            "/api/v1/rooms",
            owner,
            json!({"title": "Existing discussion", "mode": "persistent"}),
        )
        .await?;
    assert_eq!(room.room.project_id, None);

    let created: ProjectResponse = server
        .post(
            "/api/v1/projects",
            owner,
            json!({"name": "Linkable project"}),
        )
        .await?;
    let project_id = created.snapshot.project.id;
    let item: ProjectResponse = server
        .post(
            &format!("/api/v1/projects/{project_id}/work-items"),
            owner,
            json!({
                "title": "Link existing room",
                "target_outcome": "Keep the discussion connected",
                "depends_on_work_item_ids": []
            }),
        )
        .await?;
    let work_item = item.snapshot.work_items[0].clone();

    let linked: RoomSnapshotPayload = server
        .post(
            &format!(
                "/api/v1/projects/{project_id}/work-items/{}/link-room",
                work_item.id
            ),
            owner,
            json!({"room_id": room.room.id}),
        )
        .await?;
    assert_eq!(linked.room.project_id, Some(project_id));
    assert_eq!(linked.room.work_item_id, Some(work_item.id));

    let updated: ProjectResponse = server
        .post(
            &format!(
                "/api/v1/projects/{project_id}/work-items/{}/update",
                work_item.id
            ),
            owner,
            json!({
                "title": "Updated work item",
                "target_outcome": "Keep the discussion visibly connected",
                "status": "in_progress"
            }),
        )
        .await?;
    assert_eq!(updated.snapshot.work_items[0].title, "Updated work item");
    assert_eq!(
        updated.snapshot.work_items[0].status,
        WorkItemStatus::InProgress
    );
    assert_eq!(
        updated.snapshot.work_items[0].task_room_id,
        Some(room.room.id)
    );
    Ok(())
}

#[tokio::test]
async fn existing_room_can_be_linked_to_a_project_without_a_work_item() -> Result<()> {
    let server = TestServer::start().await?;
    let owner = "dev:project-only-link:Project Only";
    let room: RoomSnapshotPayload = server
        .post(
            "/api/v1/rooms",
            owner,
            json!({"title": "Project discussion", "mode": "persistent"}),
        )
        .await?;
    let created: ProjectResponse = server
        .post(
            "/api/v1/projects",
            owner,
            json!({"name": "Project-only link"}),
        )
        .await?;
    let linked: RoomSnapshotPayload = server
        .post(
            &format!("/api/v1/projects/{}/link-room", created.snapshot.project.id),
            owner,
            json!({"room_id": room.room.id}),
        )
        .await?;
    assert_eq!(linked.room.project_id, Some(created.snapshot.project.id));
    assert_eq!(linked.room.work_item_id, None);
    Ok(())
}
