use std::sync::Arc;

use anyhow::{Context, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use veon_protocol::{
    EvidenceId, ProjectId, ProjectListResponse, ProjectResponse, ProjectRole, ProjectSnapshot,
    ProjectStatus, RoomId, RoomInvite, RoomSnapshotPayload, UserId, WorkItemId, WorkItemStatus,
};
use veon_server::db::connect_and_migrate;
use veon_server::error::ServerError;
use veon_server::repo::RoomRepository;
use veon_server::repo_pg::PgRoomRepository;

use super::ManagedServer;

const PROJECTS: &str = "/api/v1/projects";

struct ProjectApi {
    server: ManagedServer,
    owner: String,
    guest: String,
    id: ProjectId,
}

impl ProjectApi {
    async fn request(
        &self,
        method: Method,
        suffix: &str,
        token: &str,
        body: Value,
        status: StatusCode,
    ) -> Result<Value> {
        let url = self
            .server
            .http_url(&format!("{PROJECTS}/{}{suffix}", self.id));
        let mut request = self.server.client.request(method, url).bearer_auth(token);
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await?;
        let actual = response.status();
        let text = response.text().await?;
        assert_eq!(actual, status, "{suffix}: {text}");
        Ok(serde_json::from_str(&text)?)
    }

    async fn snapshot(&self, token: &str) -> Result<ProjectSnapshot> {
        let json = self
            .request(Method::GET, "", token, Value::Null, StatusCode::OK)
            .await?;
        Ok(serde_json::from_value::<ProjectResponse>(json)?.snapshot)
    }

    async fn patch(&self, path: &str, token: &str, body: Value) -> Result<()> {
        self.request(Method::PATCH, path, token, body, StatusCode::OK)
            .await?;
        Ok(())
    }

    async fn listed_for_guest(&self) -> Result<bool> {
        let list = self
            .server
            .client
            .get(self.server.http_url(PROJECTS))
            .bearer_auth(&self.guest)
            .send()
            .await?
            .error_for_status()?
            .json::<ProjectListResponse>()
            .await?;
        Ok(list.projects.iter().any(|p| p.id == self.id))
    }

    async fn assert_no_access(&self) -> Result<()> {
        assert!(!self.listed_for_guest().await?);
        self.request(
            Method::GET,
            "",
            &self.guest,
            Value::Null,
            StatusCode::FORBIDDEN,
        )
        .await?;
        Ok(())
    }

    async fn set_role(&self, guest: UserId, role: ProjectRole) -> Result<()> {
        let change = json!({"user_id":guest,"role":role});
        self.patch("/members", &self.owner, change).await
    }

    async fn link_guest(&self) -> Result<(RoomId, UserId)> {
        let room: RoomSnapshotPayload = self
            .server
            .post_json(
                "/api/v1/rooms",
                &self.owner,
                &json!({"title":"Shared", "project_id":self.id}),
            )
            .await?;
        let invite: RoomInvite = self
            .server
            .post_json(
                &format!("/api/v1/rooms/{}/invites", room.room.id),
                &self.owner,
                &json!({}),
            )
            .await?;
        let joined: RoomSnapshotPayload = self
            .server
            .post_json(
                "/api/v1/rooms/join",
                &self.guest,
                &json!({"invite_token":invite.invite_token}),
            )
            .await?;
        let candidates = self.snapshot(&self.owner).await?.member_candidates;
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].display_name, "PG Guest");
        self.assert_no_access().await?;
        Ok((joined.room.id, candidates[0].user_id))
    }

    async fn create_blocked_item(&self, guest: UserId) -> Result<WorkItemId> {
        let details = json!({
            "status":"active",
            "goal":"Ship search",
            "start_date":"2028-02-29",
            "due_date":"2028-04-30"
        });
        self.patch("", &self.owner, details).await?;
        self.set_role(guest, ProjectRole::Viewer).await?;
        assert!(self.listed_for_guest().await?);
        let viewer = self.snapshot(&self.guest).await?;
        assert_eq!(viewer.member_candidates.len(), 0);
        assert!(
            viewer
                .project
                .members
                .iter()
                .any(|m| m.user_id == guest && m.role == ProjectRole::Viewer)
        );

        let item = json!({"title":"Index","target_outcome":"Fast search","due_date":"2028-04-01"});
        self.request(
            Method::POST,
            "/work-items",
            &self.guest,
            item.clone(),
            StatusCode::FORBIDDEN,
        )
        .await?;
        self.set_role(guest, ProjectRole::Member).await?;
        let created: ProjectResponse = self
            .server
            .post_json(
                &format!("{PROJECTS}/{}/work-items", self.id),
                &self.guest,
                &item,
            )
            .await?;
        let id = created.snapshot.work_items[0].id;
        let blocked = json!({"status":"blocked","blocked_reason":" Waiting for data "});
        self.patch(&format!("/work-items/{id}"), &self.guest, blocked)
            .await?;
        Ok(id)
    }

    async fn review_and_close(&self, guest: UserId, id: WorkItemId) -> Result<EvidenceId> {
        let snapshot = self.snapshot(&self.guest).await?;
        let project = snapshot.project;
        assert_eq!(project.status, ProjectStatus::Active);
        assert_eq!(project.goal.as_deref(), Some("Ship search"));
        assert_eq!(project.start_date, Some("2028-02-29".parse()?));
        assert_eq!(project.due_date, Some("2028-04-30".parse()?));
        let item = &snapshot.work_items[0];
        assert_eq!(item.id, id);
        assert_eq!(item.due_date, Some("2028-04-01".parse()?));
        assert_eq!(item.status, WorkItemStatus::Blocked);
        assert_eq!(item.blocked_reason.as_deref(), Some("Waiting for data"));

        let path = format!("/work-items/{id}");
        let review = json!({"status":"in_review","due_date":""});
        self.patch(&path, &self.guest, review).await?;
        let signoff = json!({"status":"verified","manual_signoff":"Reviewed search results"});
        self.request(
            Method::PATCH,
            &path,
            &self.guest,
            signoff.clone(),
            StatusCode::FORBIDDEN,
        )
        .await?;
        self.set_role(guest, ProjectRole::Reviewer).await?;
        self.patch(&path, &self.guest, signoff).await?;
        self.patch("", &self.owner, json!({"status":"completed"}))
            .await?;
        self.request(
            Method::PATCH,
            &path,
            &self.owner,
            json!({"title":"Changed"}),
            StatusCode::FORBIDDEN,
        )
        .await?;
        let closed = self.snapshot(&self.owner).await?;
        assert_eq!(closed.project.status, ProjectStatus::Completed);
        let verified = &closed.work_items[0];
        assert_eq!(verified.status, WorkItemStatus::Verified);
        assert_eq!(verified.due_date, None);
        assert_eq!(verified.blocked_reason, None);
        assert_eq!(verified.verification_evidences.len(), 1);
        assert!(
            verified.verification_evidences[0]
                .reference
                .contains(&guest.to_string())
        );
        Ok(verified.verification_evidences[0].id)
    }

    async fn revoke_and_reject_stale_write(
        &self,
        repo: &PgRoomRepository,
        guest: UserId,
    ) -> Result<()> {
        let mut stale = repo
            .load_project_snapshot(self.id)
            .await?
            .context("missing project")?;
        let version = stale.project.updated_at;
        self.patch("/members", &self.owner, json!({"user_id":guest}))
            .await?;
        let revoked = repo
            .load_project_snapshot(self.id)
            .await?
            .context("missing project")?;
        assert!(revoked.project.updated_at > version);
        assert!(!revoked.project.members.iter().any(|m| m.user_id == guest));
        stale.project.updated_at += chrono::Duration::seconds(1);
        stale.work_items.clear();
        for expected in [Some(version), None] {
            assert!(matches!(
                repo.save_project_snapshot(&stale, expected).await,
                Err(ServerError::Conflict(_))
            ));
        }
        assert_eq!(repo.load_project_snapshot(self.id).await?, Some(revoked));
        self.assert_no_access().await?;
        Ok(())
    }
}

async fn concurrent_project_edits(repo: &PgRoomRepository, id: ProjectId) -> Result<()> {
    let mut left = repo
        .load_project_snapshot(id)
        .await?
        .context("missing project")?;
    let expected = Some(left.project.updated_at);
    left.project.updated_at += chrono::Duration::microseconds(1);
    let mut right = left.clone();
    left.project.goal = Some("Left edit".into());
    right.project.goal = Some("Right edit".into());
    let results = tokio::join!(
        repo.save_project_snapshot(&left, expected),
        repo.save_project_snapshot(&right, expected)
    );
    let saved = match results {
        (Ok(()), Err(ServerError::Conflict(_))) => left,
        (Err(ServerError::Conflict(_)), Ok(())) => right,
        other => anyhow::bail!("expected exactly one concurrent edit to commit: {other:?}"),
    };
    assert_eq!(repo.load_project_snapshot(id).await?, Some(saved));
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_preserves_project_roles_and_revocation_after_restart() -> Result<()> {
    let url = std::env::var("VEON_TEST_DATABASE_URL")?;
    let pool = connect_and_migrate(&url).await?;
    let repo = Arc::new(PgRoomRepository::new(pool.clone()));
    let server = ManagedServer::start(repo, Some(pool.clone())).await?;
    let handles = [
        format!("owner_{}", UserId::new()),
        format!("guest_{}", UserId::new()),
    ];
    let owner = format!("dev:{}:PG Owner", handles[0]);
    let guest = format!("dev:{}:PG Guest", handles[1]);
    let created: ProjectResponse = server
        .post_json(
            PROJECTS,
            &owner,
            &json!({"name":"Search","status":"planning"}),
        )
        .await?;
    let id = created.snapshot.project.id;
    let mut api = ProjectApi {
        server,
        owner,
        guest,
        id,
    };
    assert_eq!(
        api.snapshot(&api.owner).await?.project.status,
        ProjectStatus::Planning
    );
    let (room, guest_id) = api.link_guest().await?;
    let item = api.create_blocked_item(guest_id).await?;
    drop(api.server);

    let repo = PgRoomRepository::new(pool.clone());
    api.server = ManagedServer::start(Arc::new(repo.clone()), Some(pool.clone())).await?;
    let evidence = api.review_and_close(guest_id, item).await?;
    api.revoke_and_reject_stale_write(&repo, guest_id).await?;
    // Revoking a project grant leaves the original room membership intact.
    api.server.get_snapshot(room, &api.guest).await?;
    drop(api);
    concurrent_project_edits(&repo, id).await?;

    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(room.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(id.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM evidences WHERE id = $1")
        .bind(evidence.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE auth_provider = 'dev' AND handle = ANY($1)")
        .bind(&handles[..])
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
