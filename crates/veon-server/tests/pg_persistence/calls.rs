use super::*;
use veon_protocol::{CallState, CreateCallResponse, RoomCreationId};

const LIN: &str = "dev:batchlin:Lin";
const ZHOU: &str = "dev:batchzhou:Zhou";
const CHEN: &str = "dev:batchchen:Chen";
const CALLS: &str = "/api/v1/calls";

async fn get(server: &ManagedServer, path: &str, token: &str) -> Result<Value> {
    Ok(server
        .client
        .get(server.http_url(path))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

async fn setup(server: &ManagedServer) -> Result<(Value, CreateCallResponse)> {
    for who in [ZHOU, CHEN] {
        get(server, "/api/v1/rooms", who).await?;
    }
    let people = get(server, "/api/v1/people?q=batch", LIN).await?;
    let find = |handle: &str| -> Result<Value> {
        Ok(people["people"]
            .as_array()
            .context("no directory")?
            .iter()
            .find(|p| p["handle"] == handle)
            .context("absent recipient")?["user_id"]
            .clone())
    };
    let zhou = find("batchzhou")?;
    let chen = find("batchchen")?;
    let req = json!({
        "title":"Pagination","creation_id":RoomCreationId::new(),
        "recipient_id":zhou,"additional_recipients":[chen],
        "opening_brief":{"question":"Null cursor?"},
        "sender_agent":{"display_name":"Server","adapter_kind":"codex","device_id":DeviceId::new()},
        "sender_context":{"participant_id":ParticipantId::new(),"summary":"Page","goal":"Cursor"}
    });
    let before = get(server, "/api/v1/rooms", LIN).await?;
    for invalid in [zhou, json!(UserId::new())] {
        let mut bad = req.clone();
        bad["additional_recipients"] = json!([invalid]);
        assert!(server.post_json::<Value>(CALLS, LIN, &bad).await.is_err());
    }
    assert_eq!(get(server, "/api/v1/rooms", LIN).await?, before);
    let (a, b): (CreateCallResponse, CreateCallResponse) = tokio::try_join!(
        server.post_json(CALLS, LIN, &req),
        server.post_json(CALLS, LIN, &req)
    )?;
    assert_eq!(a.call, b.call);
    assert_eq!(a.invitations.len(), 2);
    assert_eq!(a.invitations, b.invitations);
    assert_ne!(a.invitations[0].id, a.invitations[1].id);
    assert_eq!(a.room.room.id, b.room.room.id);
    assert_eq!(a.room.messages.len(), 2);
    assert_eq!(a.room.messages[0].kind, MessageKind::OpeningCard);
    assert_eq!(a.room.messages[1].kind, MessageKind::ContextCard);
    assert_eq!(a.room.participants.len(), 2);
    assert_eq!(a.room.contexts.len(), 1);
    assert_eq!(a.room.contexts[0].version, 1);
    Ok((req, a))
}

async fn finish(server: &ManagedServer, req: &Value, created: &CreateCallResponse) -> Result<()> {
    let path = |index: usize| format!("/api/v1/invitations/{}", created.invitations[index].id);
    let pending = get(server, "/api/v1/invitations", LIN).await?;
    let latest = get(server, "/api/v1/calls/latest/outcome", LIN).await?;
    let waiting: Value = server
        .post_json(&format!("{}/later", path(0)), ZHOU, &json!({}))
        .await?;
    assert_eq!(waiting["state"], "waiting");
    assert_eq!(get(server, "/api/v1/invitations", LIN).await?, pending);
    assert_eq!(
        get(server, "/api/v1/calls/latest/outcome", LIN).await?,
        latest
    );
    let preview = get(server, &format!("{}/audience", path(1)), CHEN).await?;
    assert_eq!(preview["people"].as_array().map(Vec::len), Some(3));
    assert_eq!(preview["agents"].as_array().map(Vec::len), Some(1));
    let _: Value = server
        .post_json(&format!("{}/decline", path(0)), ZHOU, &json!({}))
        .await?;
    let reply = format!("{}/reply", path(1));
    let mut request = json!({"audience":preview,"content":"Only null"});
    assert!(
        server
            .post_json::<Value>(&reply, CHEN, &request)
            .await
            .is_err()
    );
    request["audience"] = get(server, &format!("{}/audience", path(1)), CHEN).await?;
    let joined: RoomSnapshotPayload = server.post_json(&reply, CHEN, &request).await?;
    assert_eq!(joined.messages.len(), 3);
    assert_eq!(joined.messages[2].reply_to_seq, Some(1));
    let receipt = format!(
        "{CALLS}/creations/{}",
        req["creation_id"].as_str().context("missing key")?
    );
    for other in [ZHOU, CHEN] {
        assert_eq!(get(server, &receipt, other).await?, Value::Null);
    }
    let recovered: CreateCallResponse = serde_json::from_value(get(server, &receipt, LIN).await?)?;
    let retried: CreateCallResponse = server.post_json(CALLS, LIN, req).await?;
    assert_eq!(recovered, retried);
    assert_eq!(retried.room.room.id, created.room.room.id);
    assert_eq!(retried.invitations[0].state, CallState::Declined);
    assert_eq!(retried.invitations[1].state, CallState::Joined);
    assert_eq!(retried.room.messages.len(), 3);
    let mut changed = req.clone();
    changed["additional_recipients"] = json!([]);
    assert!(
        server
            .post_json::<Value>(CALLS, LIN, &changed)
            .await
            .is_err()
    );
    assert_eq!(get(server, "/api/v1/invitations", ZHOU).await?, json!([]));
    let outcome_path = format!("/api/v1/rooms/{}/outcome", created.room.room.id);
    assert!(get(server, &outcome_path, ZHOU).await.is_err());
    let results = get(server, &outcome_path, LIN).await?;
    assert_eq!(results["replies"][0]["author"], "Chen");
    assert_eq!(results["replies"][0]["content"], "Only null");
    assert_eq!(results["replies"][0]["reply_to_seq"], 1);
    let source = format!("/api/v1/rooms/{}/messages/3/source", created.room.room.id);
    assert!(get(server, &source, ZHOU).await.is_err());
    assert_eq!(
        get(server, &source, LIN).await?["message"],
        results["replies"][0]
    );
    assert_eq!(results["latest_decision"], Value::Null);
    assert_eq!(results["invitations"].as_array().map(Vec::len), Some(2));
    for state in ["declined", "joined"] {
        assert!(
            results["invitations"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|r| r["state"] == state))
        );
    }
    let member = get(server, &outcome_path, CHEN).await?;
    assert_eq!(member["invitations"].as_array().map(Vec::len), Some(1));
    assert_eq!(member["invitations"][0]["state"], "joined");
    assert!(!member.to_string().contains("local_session_ref"));
    invite_to_quote(server, created).await
}

async fn invite_to_quote(server: &ManagedServer, created: &CreateCallResponse) -> Result<()> {
    let room = created.room.room.id;
    let roster = format!("/api/v1/rooms/{room}/audience");
    let path = format!("/api/v1/rooms/{room}/invitations");
    let mut draft = json!({
        "recipient_id":created.call.recipient_id, "question":"Which client versions?",
        "source_seq":3, "audience":get(server, &roster, CHEN).await?
    });
    for (key, value) in [
        ("source_seq", json!(2)),
        ("source_seq", json!(97)),
        ("audience", Value::Null),
        ("audience", json!({"people":[],"agents":[]})),
        ("question", json!("   ")),
        ("question", json!("a".repeat(301))),
    ] {
        let mut invalid = draft.clone();
        invalid[key] = value;
        assert!(
            server
                .post_json::<Value>(&path, CHEN, &invalid)
                .await
                .is_err()
        );
    }
    assert!(server.post_json::<Value>(&path, LIN, &draft).await.is_err());
    let sent: Value = server.post_json(&path, CHEN, &draft).await?;
    assert_eq!(sent["source_seq"], 3);
    assert_eq!(sent["opening_brief"]["question"], "Which client versions?");
    assert!(!sent.to_string().contains("Only null"));
    assert!(server.get_snapshot(room, ZHOU).await.is_err());
    let id = sent["id"].as_str().context("missing id")?;
    let invite = format!("/api/v1/invitations/{id}");
    let _: Value = server
        .post_json(&format!("{invite}/later"), ZHOU, &json!({}))
        .await?;
    let retried: Value = server.post_json(&path, CHEN, &draft).await?;
    assert_eq!(retried["id"], sent["id"]);
    assert_eq!(retried["state"], "ringing");
    let result = get(server, &format!("/api/v1/rooms/{room}/outcome"), CHEN).await?;
    assert!(result["invitations"].as_array().is_some_and(|rows| {
        rows.iter()
            .any(|i| i["id"] == sent["id"] && i["state"] == "ringing")
    }));
    draft["audience"] = get(server, &roster, LIN).await?;
    assert!(server.post_json::<Value>(&path, LIN, &draft).await.is_err());
    draft["question"] = json!("Unreviewed edit");
    assert!(
        server
            .post_json::<Value>(&path, CHEN, &draft)
            .await
            .is_err()
    );
    let reply: RoomSnapshotPayload = server
        .post_json(
            &format!("{invite}/reply"),
            ZHOU,
            &json!({"audience":draft["audience"],"content":"v1","reply_to_seq":1}),
        )
        .await?;
    assert_eq!(reply.room.id, room);
    assert_eq!(reply.messages.len(), 4);
    assert_eq!(reply.messages[3].reply_to_seq, Some(3));
    Ok(())
}

#[tokio::test]
async fn group_calls_are_atomic_and_recover_ids_after_restarting_the_registry() -> Result<()> {
    let repo = Arc::new(InMemoryRoomRepository::new());
    let (req, created) = setup(&ManagedServer::start(repo.clone(), None).await?).await?;
    finish(&ManagedServer::start(repo, None).await?, &req, &created).await
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_recovers_independent_invitations_and_exact_room_after_restart() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let start = || {
        ManagedServer::start(
            Arc::new(PgRoomRepository::new(pool.clone())),
            Some(pool.clone()),
        )
    };
    let (req, created) = setup(&start().await?).await?;
    finish(&start().await?, &req, &created).await?;
    sqlx::query("DELETE FROM rooms WHERE id=$1")
        .bind(created.room.room.id.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}
