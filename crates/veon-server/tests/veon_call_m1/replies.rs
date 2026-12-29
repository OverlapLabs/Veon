use super::{CallTestServer, LIN, ZHOU, sample_brief};
use anyhow::{Result, anyhow};
use reqwest::StatusCode;
use serde_json::{Value, json};
use veon_protocol::{CreateCallResponse, MessageId};

async fn offered() -> Result<(CallTestServer, CreateCallResponse, Value)> {
    let server = CallTestServer::start(true).await?;
    server.get("/api/v1/rooms", ZHOU).await?;
    let (_, people) = server.get("/api/v1/people", LIN).await?;
    let (_,data)=server.post("/api/v1/calls",LIN,&json!({
        "recipient_id":people["people"][0]["user_id"],"title":"分页","opening_brief":sample_brief()
    })).await?;
    let created: CreateCallResponse = serde_json::from_value(data)?;
    let path = format!("/api/v1/invitations/{}/audience", created.call.id);
    let (status, audience) = server.get(&path, ZHOU).await?;
    assert_eq!(status, StatusCode::OK);
    assert!(audience.get("messages").is_none());
    assert_eq!(audience["people"].as_array().map(Vec::len), Some(2));
    Ok((server, created, audience))
}

#[tokio::test]
async fn two_devices_submit_a_single_first_reply_anchored_to_the_opening() -> Result<()> {
    let (server, created, audience) = offered().await?;
    let path = format!("/api/v1/invitations/{}/reply", created.call.id);
    let request = json!({"audience":audience,"content":"Only null stops", "reply_to_seq":310});
    assert_eq!(
        server.post(&path, LIN, &request).await?.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        server
            .post(&path, ZHOU, &json!({"audience":audience,"content":" "}))
            .await?
            .0,
        StatusCode::BAD_REQUEST
    );
    let (a, b) = tokio::try_join!(
        server.post(&path, ZHOU, &request),
        server.post(&path, ZHOU, &request)
    )?;
    for (status, body) in [a, b] {
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["participants"].as_array().map(Vec::len), Some(2));
        assert_eq!(body["messages"].as_array().map(Vec::len), Some(2));
        assert_eq!(body["messages"][1]["reply_to_seq"], 1);
        assert_eq!(body["messages"][1]["content"], "Only null stops");
        assert_eq!(body["messages"][1]["id"], created.call.id.to_string());
    }
    let (_, outcome) = server.get("/api/v1/calls/latest/outcome", LIN).await?;
    assert_eq!(outcome["state"], "joined");
    assert_eq!(outcome["replies"][0]["kind"], "human");
    assert_eq!(
        server
            .post(
                &path,
                ZHOU,
                &json!({"audience":audience,"content":"different"})
            )
            .await?
            .0,
        StatusCode::CONFLICT
    );
    Ok(())
}

#[tokio::test]
async fn rechecks_audience_before_adding_recipient_and_never_wakes_an_agent() -> Result<()> {
    let (server, created, audience) = offered().await?;
    let room = created.call.room_id;
    let path = format!("/api/v1/invitations/{}/reply", created.call.id);
    let roster = format!("/api/v1/invitations/{}/audience", created.call.id);
    let chen = "dev:chen:Chen";
    assert_eq!(server.get(&roster, chen).await?.0, StatusCode::NOT_FOUND);
    let (_, people) = server.get("/api/v1/people?q=chen", LIN).await?;
    let add = format!("/api/v1/rooms/{room}/invitations");
    assert_eq!(
        server
            .post(
                &add,
                LIN,
                &json!({"recipient_id":people["people"][0]["user_id"]})
            )
            .await?
            .0,
        StatusCode::OK
    );
    let mut request = json!({"audience":audience,"adapter_kind":"claude_code","content":"@Codex should not wake"});
    assert_eq!(
        server.post(&path, ZHOU, &request).await?.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        server.get(&format!("/api/v1/rooms/{room}"), ZHOU).await?.0,
        StatusCode::FORBIDDEN
    );
    request["audience"] = server.get(&roster, ZHOU).await?.1;
    let (status, res) = server.post(&path, ZHOU, &request).await?;
    assert_eq!(status, StatusCode::OK, "{res}");
    let authors = res["participants"]
        .as_array()
        .ok_or_else(|| anyhow!("no participants"))?;
    let author = authors
        .iter()
        .find(|a| a["kind"] == "agent")
        .ok_or_else(|| anyhow!("no author"))?;
    assert_eq!(author["display_name"], "Zhou的 Claude Code");
    assert_eq!(author["status"], "detached");
    assert!(author["local_session_ref"].is_null());
    assert_eq!(res["messages"][1]["sender_participant_id"], author["id"]);
    assert_eq!(res["messages"][1]["mentions"], json!([]));
    assert_eq!(res["active_turns"], json!([]));
    assert_eq!(res["contexts"], json!([]));
    let new_path = format!("/api/v1/rooms/{room}/reviewed-replies/{}", MessageId::new());
    request["audience"] = server
        .get(&format!("/api/v1/rooms/{room}/audience"), LIN)
        .await?
        .1;
    request["reply_to_seq"] = json!(2);
    request["adapter_kind"] = json!("codex");
    request["content"] = json!("Server confirmed");
    assert_eq!(
        server.post(&new_path, chen, &request).await?.0,
        StatusCode::FORBIDDEN
    );
    for _ in 0..2 {
        let (status, body) = server.post(&new_path, LIN, &request).await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["messages"].as_array().map(Vec::len), Some(3));
        assert_eq!(body["messages"][2]["reply_to_seq"], 2);
    }
    Ok(())
}

#[tokio::test]
async fn pair_checks_require_two_owners_and_retry_without_starting_another_turn() -> Result<()> {
    let (server, created, audience) = offered().await?;
    let room = created.call.room_id;
    let reply = format!("/api/v1/invitations/{}/reply", created.call.id);
    let invalid = json!({"audience":audience, "content":"pair", "check_with":[
        veon_protocol::ParticipantId::new(),veon_protocol::ParticipantId::new()]});
    assert_eq!(
        server.post(&reply, ZHOU, &invalid).await?.0,
        StatusCode::BAD_REQUEST
    );
    let welcome = json!({"audience":audience, "content":"one reply"});
    assert_eq!(server.post(&reply, ZHOU, &welcome).await?.0, StatusCode::OK);
    let mut ids = vec![];
    for (name, owner) in [("Server", LIN), ("Client", ZHOU), ("Extra", LIN)] {
        let agent = json!({"display_name":name,"adapter_kind":"codex","device_id":veon_protocol::DeviceId::new(),
            "capability_mode":"active","status":"live"});
        let (status, body) = server
            .post(&format!("/api/v1/rooms/{room}/participants"), owner, &agent)
            .await?;
        assert_eq!(status, StatusCode::OK, "{body}");
        ids.push(body["id"].clone());
    }
    let (_, roster) = server
        .get(&format!("/api/v1/rooms/{room}/audience"), LIN)
        .await?;
    let mut request = json!({"audience":roster, "content":"Please both verify once", "reply_to_seq":1,
        "check_with":[ids[0],ids[2]]});
    let path = format!("/api/v1/rooms/{room}/reviewed-replies/{}", MessageId::new());
    assert_eq!(
        server.post(&path, LIN, &request).await?.0,
        StatusCode::CONFLICT
    );
    request["check_with"] = json!([ids[0], ids[1]]);
    assert_eq!(
        server.post(&path, ZHOU, &request).await?.0,
        StatusCode::CONFLICT
    );
    let (status, body) = server.post(&path, LIN, &request).await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["active_turns"][0]["turn"]["participant_id"], ids[0]);
    assert_eq!(body["active_turns"][0]["trigger_seq"], 1);
    assert_eq!(body["queued_turns"][0]["participant_id"], ids[1]);
    assert_eq!(body["queued_turns"][0]["trigger_seq"], 1);
    let (status, replayed) = server.post(&path, LIN, &request).await?;
    assert_eq!(status, StatusCode::OK, "{replayed}");
    assert_eq!(replayed["messages"], body["messages"]);
    assert_eq!(
        replayed["active_turns"][0]["turn"],
        body["active_turns"][0]["turn"]
    );
    Ok(())
}

#[tokio::test]
async fn withdrawal_preserves_history_and_reinviting_does_not_reuse_a_call_brief() -> Result<()> {
    let (server, created, _) = offered().await?;
    let call = created.call;
    let path = format!("/api/v1/invitations/{}", call.id);
    let resp = server
        .client
        .delete(server.url(&path))
        .bearer_auth(LIN)
        .send()
        .await?;
    assert_eq!(resp.status(), StatusCode::OK);
    let outcome = format!("/api/v1/calls/{}/outcome", call.id);
    assert_eq!(server.get(&outcome, LIN).await?.1["state"], "cancelled");
    assert_eq!(
        server.get(&format!("{path}/audience"), ZHOU).await?.0,
        StatusCode::NOT_FOUND
    );
    let add = format!("/api/v1/rooms/{}/invitations", call.room_id);
    let (_, new) = server
        .post(&add, LIN, &json!({"recipient_id":call.recipient_id}))
        .await?;
    assert_ne!(new["id"], call.id.to_string());
    assert!(new["opening_brief"].is_null());
    assert_eq!(server.get(&outcome, LIN).await?.1["state"], "cancelled");
    Ok(())
}

#[tokio::test]
async fn redeeming_a_code_completes_the_personal_offer_without_sending_a_reply() -> Result<()> {
    let (server, created, _) = offered().await?;
    let room = created.call.room_id;
    let path = format!("/api/v1/rooms/{room}/invites");
    let (_, code) = server.post(&path, LIN, &json!({})).await?;
    let (_, joined) = server
        .post(
            "/api/v1/rooms/join",
            ZHOU,
            &json!({"invite_token":code["invite_token"]}),
        )
        .await?;
    assert_eq!(joined["room"]["id"], room.to_string());
    let path = format!("/api/v1/calls/{}/outcome", created.call.id);
    let (_, outcome) = server.get(&path, LIN).await?;
    assert_eq!(outcome["state"], "joined");
    assert_eq!(outcome["replies"], json!([]));
    assert_eq!(server.get("/api/v1/invitations", LIN).await?.1, json!([]));
    Ok(())
}

#[tokio::test]
async fn joining_validates_the_inviter_and_opening_request_before_admission() -> Result<()> {
    let (server, created, _) = offered().await?;
    let room = created.call.room_id;
    let answer = format!("/api/v1/invitations/{}/answer", created.call.id);
    let passive =
        json!({"display_name":"Reader","adapter_kind":"codex","capability_mode":"passive"});
    let automatic = json!({"attach_agent":passive,"auto_opening_reply":true});
    assert_eq!(
        server.post(&answer, ZHOU, &automatic).await?.0,
        StatusCode::BAD_REQUEST
    );
    let mut inviter = created.room.participants[0].clone();
    inviter.status = veon_protocol::ParticipantStatus::Detached;
    let handle = server
        .state
        .rooms
        .get_room(room)
        .await?
        .ok_or_else(|| anyhow!("missing room"))?;
    handle.upsert_participant(inviter).await?;
    assert_eq!(
        server.post(&answer, ZHOU, &json!({})).await?.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(handle.snapshot(None).await?.participants.len(), 1);
    Ok(())
}

#[tokio::test]
async fn explicit_opening_trigger_rejects_a_passive_agent() -> Result<()> {
    let (server, created, _) = offered().await?;
    let room = created.call.room_id;
    let agent = json!({"display_name":"Reader","adapter_kind":"codex","capability_mode":"passive"});
    let (status, p) = server
        .post(&format!("/api/v1/rooms/{room}/participants"), LIN, &agent)
        .await?;
    assert_eq!(status, StatusCode::OK);
    let path = format!("/api/v1/rooms/{room}/opening-reply");
    let (status, result) = server
        .post(&path, LIN, &json!({"participant_id":p["id"]}))
        .await?;
    assert_eq!(status, StatusCode::CONFLICT, "{result}");
    assert_eq!(result["code"], "agent_offline");
    Ok(())
}

#[tokio::test]
async fn message_sources_are_member_only_and_resolve_beyond_recent_excerpts() -> Result<()> {
    let (server, created, _) = offered().await?;
    let room = created.call.room_id;
    let path = |seq| format!("/api/v1/rooms/{room}/messages/{seq}/source");
    let actor = server
        .state
        .rooms
        .get_room(room)
        .await?
        .ok_or_else(|| anyhow!("missing room"))?;
    let long = "只认 null。".repeat(140);
    let speaker = created.room.participants[0].id;
    let first = actor
        .send_human_message(speaker, long.clone(), vec![], vec![])
        .await?;
    for _ in 0..14 {
        actor
            .send_human_message(speaker, "Later".into(), vec![], vec![])
            .await?;
    }
    assert_eq!(
        server.get(&path(first.seq), ZHOU).await?.0,
        StatusCode::FORBIDDEN
    );
    let answer = format!("/api/v1/invitations/{}/answer", created.call.id);
    assert_eq!(
        server.post(&answer, ZHOU, &json!({})).await?.0,
        StatusCode::OK
    );
    let (status, source) = server.get(&path(first.seq), ZHOU).await?;
    assert_eq!(status, StatusCode::OK, "{source}");
    assert_eq!(source["message"]["content"], long);
    assert_eq!(source["message"]["author"], "Lin");
    assert_eq!(source["message"]["seq"], first.seq);
    assert_eq!(source["room_id"], room.to_string());
    assert!(!source.to_string().contains("Later"));
    assert!(source.get("participants").is_none());
    assert_eq!(server.get(&path(99), ZHOU).await?.0, StatusCode::NOT_FOUND);
    Ok(())
}
