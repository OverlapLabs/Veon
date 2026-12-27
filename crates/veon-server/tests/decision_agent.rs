use std::sync::Arc;

use anyhow::{Context, Result};
use reqwest::{Client, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use veon_protocol::{
    ParticipantId, ParticipantKind, ParticipantSummary, RoomId, RoomInvite, RoomSnapshotPayload,
    RoomSummary, UserId,
};
use veon_server::actor::RoomRegistry;
use veon_server::auth::DevTokenAuthProvider;
use veon_server::db::connect_and_migrate;
use veon_server::http::{AppState, build_router};
use veon_server::repo::{InMemoryRoomRepository, RoomRepository};
use veon_server::repo_pg::PgRoomRepository;

const OWNER: &str = "dev:lin:Lin";
const MEMBER: &str = "dev:zhou:Zhou";

struct Server {
    rooms: String,
    client: Client,
    task: JoinHandle<()>,
}

impl Server {
    async fn start(repo: Arc<dyn RoomRepository>) -> Result<Self> {
        let router = build_router(Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::with_repository(repo),
            db: None,
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let rooms = format!("http://{}/api/v1/rooms", listener.local_addr()?);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(Self {
            rooms,
            client: Client::new(),
            task,
        })
    }

    async fn post<T: DeserializeOwned>(&self, path: &str, token: &str, body: Value) -> Result<T> {
        Ok(self
            .client
            .post(format!("{}{path}", self.rooms))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn agent(
        &self,
        id: RoomId,
        token: &str,
        name: &str,
        status: &str,
    ) -> Result<ParticipantId> {
        let participant: ParticipantSummary = self
            .post(
                &format!("/{id}/participants"),
                token,
                json!({"display_name":name, "adapter_kind":"codex", "status":status}),
            )
            .await?;
        Ok(participant.id)
    }

    async fn patch(&self, id: RoomId, token: &str, body: Value) -> Result<Response> {
        Ok(self
            .client
            .patch(format!("{}/{id}/governance", self.rooms))
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?)
    }

    async fn update(&self, id: RoomId, token: &str, body: Value) -> Result<RoomSummary> {
        Ok(self
            .patch(id, token, body)
            .await?
            .error_for_status()?
            .json()
            .await?)
    }

    async fn snapshot(&self, id: RoomId, token: &str) -> Result<RoomSnapshotPayload> {
        Ok(self
            .client
            .get(format!("{}/{id}", self.rooms))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn choose(id: ParticipantId) -> Value {
    json!({"decision_agent":{"participant":id}})
}

#[tokio::test]
async fn decision_agent_changes_require_room_authority_and_are_atomic() -> Result<()> {
    let api = Server::start(Arc::new(InMemoryRoomRepository::new())).await?;
    let room: RoomSnapshotPayload = api.post("", OWNER, json!({"title":"Planning"})).await?;
    let id = room.room.id;
    let invite: RoomInvite = api
        .post(&format!("/{id}/invites"), OWNER, json!({}))
        .await?;
    let joined: RoomSnapshotPayload = api
        .post("/join", MEMBER, json!({"invite_token":invite.invite_token}))
        .await?;
    let guest = joined
        .participants
        .iter()
        .find(|p| p.display_name == "Zhou")
        .context("guest did not join")?;
    let first = api.agent(id, OWNER, "First", "offline").await?;
    let second = api.agent(id, OWNER, "Second", "dormant").await?;
    let detached = api.agent(id, OWNER, "Removed", "detached").await?;
    let other: RoomSnapshotPayload = api.post("", OWNER, json!({"title":"Other"})).await?;
    let foreign = api.agent(other.room.id, OWNER, "Other", "offline").await?;

    let original = api.update(id, OWNER, choose(first)).await?;
    assert_eq!(original.governance_policy.decision_agent_id, Some(first));
    assert_eq!(
        api.patch(id, MEMBER, choose(second)).await?.status(),
        StatusCode::FORBIDDEN
    );
    for invalid in [guest.id, detached, foreign] {
        let request = json!({
            "dri_user_id":guest.owner_user_id,
            "decision_agent":{"participant":invalid},
            "governance_policy":{"escalation_timeout_minutes":15}
        });
        assert_eq!(
            api.patch(id, OWNER, request).await?.status(),
            StatusCode::BAD_REQUEST
        );
        let unchanged = api.snapshot(id, OWNER).await?.room;
        assert_eq!(unchanged.dri_user_id, original.dri_user_id);
        assert_eq!(unchanged.governance_policy, original.governance_policy);
    }

    let delegated = api
        .update(id, OWNER, json!({"dri_user_id":guest.owner_user_id}))
        .await?;
    assert_eq!(delegated.dri_user_id, Some(guest.owner_user_id));
    assert_eq!(delegated.governance_policy.decision_agent_id, Some(first));
    let selected = api.update(id, MEMBER, choose(second)).await?;
    assert_eq!(selected.governance_policy.decision_agent_id, Some(second));
    // A settings form based on an earlier snapshot may echo the previous choice.
    let mut stale = original.governance_policy;
    stale.escalation_timeout_minutes = Some(30);
    let edited = api
        .update(id, OWNER, json!({"governance_policy":stale}))
        .await?;
    assert_eq!(
        edited.governance_policy.escalation_timeout_minutes,
        Some(30)
    );
    assert_eq!(edited.governance_policy.decision_agent_id, Some(second));
    assert_eq!(
        api.snapshot(id, MEMBER).await?.room.governance_policy,
        edited.governance_policy
    );
    Ok(())
}

#[tokio::test]
async fn concurrent_editors_preserve_agent_selection_and_reviewed_governance() -> Result<()> {
    let api = Server::start(Arc::new(InMemoryRoomRepository::new())).await?;
    let room: RoomSnapshotPayload = api.post("", OWNER, json!({"title":"Planning"})).await?;
    let id = room.room.id;
    let invite: RoomInvite = api
        .post(&format!("/{id}/invites"), OWNER, json!({}))
        .await?;
    let joined: RoomSnapshotPayload = api
        .post("/join", MEMBER, json!({"invite_token":invite.invite_token}))
        .await?;
    let guest = joined
        .participants
        .iter()
        .find(|p| p.display_name == "Zhou")
        .context("guest did not join")?
        .owner_user_id;
    let first = api.agent(id, OWNER, "First", "offline").await?;
    let second = api.agent(id, OWNER, "Second", "offline").await?;
    let original = api.update(id, OWNER, json!({"dri_user_id": guest})).await?;
    let pick =
        |agent| json!({"decision_agent":{"participant":agent},"expected_decision_agent":"auto"});
    api.update(id, MEMBER, pick(first)).await?;
    let edit = |minutes| {
        json!({
            "expected_dri_user_id": guest, "expected_governance_policy": original.governance_policy,
            "governance_policy":{"escalation_timeout_minutes": minutes},
        })
    };
    let updated = api.update(id, OWNER, edit(30)).await?;
    assert_eq!(updated.governance_policy.decision_agent_id, Some(first));
    assert_eq!(
        api.patch(id, MEMBER, edit(45)).await?.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        api.patch(id, OWNER, pick(second)).await?.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(api.snapshot(id, OWNER).await?.room, updated);

    let restore = json!({
        "decision_agent":"auto", "expected_decision_agent":{"participant":first}
    });
    let restored = api.update(id, MEMBER, restore).await?;
    assert_eq!(restored.governance_policy.decision_agent_id, None);
    assert_eq!(
        restored.governance_policy.escalation_timeout_minutes,
        Some(30)
    );
    let change = json!({"dri_user_id":original.created_by,"expected_dri_user_id":guest});
    api.update(id, OWNER, change.clone()).await?;
    assert_eq!(
        api.patch(id, OWNER, change).await?.status(),
        StatusCode::CONFLICT
    );
    Ok(())
}

#[tokio::test]
async fn invalid_policies_and_unknown_signers_never_enter_a_room() -> Result<()> {
    let api = Server::start(Arc::new(InMemoryRoomRepository::new())).await?;
    let initial: RoomSnapshotPayload = api.post("", OWNER, json!({"title":"API"})).await?;
    let id = initial.room.id;
    let owner = initial.room.created_by;
    let outsider = UserId::new();
    for policy in [
        json!({"required_reviewer_user_ids":[owner, outsider]}),
        json!({"delegate_user_id":outsider}),
        json!({"emergency_override_user_ids":[outsider]}),
        json!({"decision_type_rules":[{"decision_kind":"implementation","required_approver_user_ids":[outsider]}]}),
        json!({"codeowner_rules":[{"path_prefix":"app/","required_reviewer_user_ids":[outsider]}]}),
        json!({"codeowner_rules":[{"path_prefix":"./","required_reviewer_user_ids":[owner]}]}),
        json!({"codeowner_rules":[{"path_prefix":"app/","required_reviewer_user_ids":[]}]}),
        json!({"escalation_timeout_minutes":0}),
    ] {
        let body = json!({"governance_policy":policy,"dri_user_id":owner});
        assert_eq!(
            api.patch(id, OWNER, body).await?.status(),
            StatusCode::BAD_REQUEST
        );
    }
    let invalid = json!({"content":"Cursor","required_approver_user_ids":[outsider]});
    let response = api
        .client
        .post(format!("{}/{id}/decisions/draft", api.rooms))
        .bearer_auth(OWNER)
        .json(&invalid)
        .send()
        .await?;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let after = api.snapshot(id, OWNER).await?;
    assert_eq!(after.decisions, initial.decisions);
    assert_eq!(after.room, initial.room);
    Ok(())
}

async fn round_trip(repo: Arc<dyn RoomRepository>, token: &str) -> Result<RoomId> {
    let api = Server::start(Arc::clone(&repo)).await?;
    let room: RoomSnapshotPayload = api.post("", token, json!({"title":"Recovery"})).await?;
    let id = room.room.id;
    assert_eq!(room.room.governance_policy.decision_agent_id, None);
    let first = api.agent(id, token, "Zeta", "offline").await?;
    let second = api.agent(id, token, "Alpha", "dormant").await?;
    api.update(id, token, choose(second)).await?;
    let _: ParticipantSummary = api
        .post(
            &format!("/{id}/participants"),
            token,
            json!({"participant_id":first,"display_name":"Renamed"}),
        )
        .await?;
    drop(api);

    let restored = Server::start(Arc::clone(&repo)).await?;
    let snapshot = restored.snapshot(id, token).await?;
    assert_eq!(
        snapshot.room.governance_policy.decision_agent_id,
        Some(second)
    );
    let order: Vec<_> = snapshot
        .participants
        .iter()
        .filter(|p| p.kind == ParticipantKind::Agent)
        .map(|p| p.id)
        .collect();
    assert_eq!(order, [first, second]);
    let auto = restored
        .update(id, token, json!({"decision_agent":"auto"}))
        .await?;
    assert_eq!(auto.governance_policy.decision_agent_id, None);
    restored.update(id, token, choose(second)).await?;
    let _: ParticipantSummary = restored
        .post(
            &format!("/{id}/participants"),
            token,
            json!({"participant_id":second,"status":"detached"}),
        )
        .await?;
    let detached = restored.snapshot(id, token).await?;
    assert_eq!(detached.room.governance_policy.decision_agent_id, None);
    drop(restored);
    let registry = RoomRegistry::with_repository(repo);
    let handle = registry
        .get_room(id)
        .await?
        .context("room missing after reset")?;
    let reset = handle.snapshot(None).await?;
    assert_eq!(reset.room.governance_policy.decision_agent_id, None);
    Ok(id)
}

#[tokio::test]
async fn explicit_choice_and_automatic_join_order_survive_actor_reload() -> Result<()> {
    round_trip(Arc::new(InMemoryRoomRepository::new()), OWNER).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_preserves_decision_agent_and_join_order() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let handle = format!("decision_agent_{}", UserId::new());
    let token = format!("dev:{handle}:Owner");
    let id = round_trip(Arc::new(PgRoomRepository::new(pool.clone())), &token).await?;
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(id.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE auth_provider = 'dev' AND handle = $1")
        .bind(&handle)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
