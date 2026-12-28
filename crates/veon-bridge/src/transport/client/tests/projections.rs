use super::*;
use std::fs;
use veon_protocol::{DecisionStatus, RoomState, RoomStateChangedPayload};

async fn mount(client: &BridgeClient, agent: &mut ParticipantSummary, workspace: &Path) {
    agent.adapter_kind = Some(AdapterKind::Codex);
    client
        .register_binding(LocalParticipantBinding {
            room_id: agent.room_id,
            participant_id: agent.id,
            workspace_root: workspace.to_owned(),
            adapter: Arc::new(crate::CodexAdapter::with_home(workspace.to_owned())),
        })
        .await;
}

fn snapshot(
    agent: &ParticipantSummary,
    first: &DecisionRecord,
) -> Result<RoomSnapshotPayload, serde_json::Error> {
    let mut separate = first.clone();
    separate.id = DecisionId::new();
    separate.title = "Keep stable ordering".into();
    separate.acks.clear();
    let mut inherited = separate.clone();
    inherited.id = DecisionId::new();
    inherited.room_id = RoomId::new();
    inherited.title = "Upstream API".into();
    serde_json::from_value(json!({
        "room":{"id":agent.room_id,"title":"Test","mode":"standalone","state":"idle",
            "default_turn_limit":1,"created_by":agent.owner_user_id,"created_at":Utc::now(),"updated_at":Utc::now()},
        "participants":[agent],"contexts":[],"messages":[],"decisions":[first, separate],
        "inherited_decisions":[inherited]
    }))
}

fn revision(old: &DecisionRecord) -> DecisionRecord {
    let mut next = old.clone();
    next.id = DecisionId::new();
    next.supersedes_decision_id = Some(old.id);
    next.title = "Adopt cursor keys".into();
    next.version += 1;
    next.confirmed_at = Some(Utc::now());
    next.acks.clear();
    next
}

#[tokio::test]
async fn revisions_without_invites_refresh_only_the_existing_public_baseline() -> TestResult {
    let dir = tempfile::tempdir()?;
    let workspace = dir.path();
    let (client, mut agent, payload) = connected(workspace)?;
    mount(&client, &mut agent, workspace).await;
    let room = agent.room_id;
    client.state.set_room_auto_writeback(room, true)?;
    let (tx, mut rx) = mpsc::channel(4);
    let mut old = payload.active_decisions[0].clone();
    old.title = "Original pagination".into();
    let snap = snapshot(&agent, &old)?;
    let next = revision(&old);
    let root_dir = workspace.join(".veon/rooms").join(room.to_string());
    let index = root_dir.join("current.md");
    let handoff = workspace.join(handoff_path(&payload));

    // Do not wait for the initial repair. A new revision may follow immediately.
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(snap.clone()), &tx)
        .await;
    old.status = DecisionStatus::Superseded;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(old.clone()), &tx)
        .await;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(next.clone()), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    let updated = fs::read_to_string(&index)?;
    assert!(updated.contains("Adopt cursor keys"));
    assert!(updated.contains("Keep stable ordering"));
    assert!(updated.contains("Upstream API"));
    assert!(!updated.contains("Original pagination"));
    assert!(!updated.contains("Implement"));
    assert!(handoff.is_file());
    assert!(
        root_dir
            .join(format!("decisions/{}/v2.md", next.id))
            .is_file()
    );
    assert!(
        !workspace
            .join(handoff_path(&handoff_payload(&next, &agent, None)))
            .exists()
    );
    assert!(rx.try_recv().is_err());

    // Neither a stale decision nor a receipt can republish the original.
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(snap.decisions[0].clone()), &tx)
        .await;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(next.clone()), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    assert_eq!(fs::read_to_string(&index)?, updated);

    let mut withdrawn = snap;
    withdrawn.decisions[0] = next.clone();
    withdrawn.inherited_decisions.clear();
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(withdrawn), &tx)
        .await;
    let third = revision(&next);
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(third.clone()), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    let after = fs::read_to_string(&index)?;
    assert!(after.contains(&format!("decisions/{}/v3.md", third.id)));
    assert!(!after.contains("Upstream API"));
    client.state.set_room_auto_writeback(room, false)?;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(revision(&third)), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    assert_eq!(fs::read_to_string(index)?, after);
    assert!(rx.try_recv().is_err());
    Ok(())
}

#[tokio::test]
async fn live_consensus_never_opts_in_a_workspace_or_writes_after_unsubscribe() -> TestResult {
    let dir = tempfile::tempdir()?;
    let workspace = dir.path();
    let (client, mut agent, payload) = connected(workspace)?;
    mount(&client, &mut agent, workspace).await;
    let room = agent.room_id;
    let (tx, mut rx) = mpsc::channel(4);
    let mut first = payload.active_decisions[0].clone();
    first.acks.clear();
    client.state.set_room_auto_writeback(room, true)?;
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(snapshot(&agent, &first)?), &tx)
        .await;
    let second = revision(&first);
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(second.clone()), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    assert!(!workspace.join(".veon").exists());

    let base = workspace.join(".veon/rooms").join(room.to_string());
    fs::create_dir_all(&base)?;
    let index = base.join("current.md");
    fs::write(&index, "unchanged")?;
    client
        .handle_incoming_event(
            WsEvent::RoomStateChanged(RoomStateChangedPayload {
                room_id: room,
                state: RoomState::Archived,
                state_version: None,
            }),
            &tx,
        )
        .await;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(revision(&second)), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    assert_eq!(fs::read_to_string(&index)?, "unchanged");
    client.unsubscribe_room(room).await?;
    client
        .handle_incoming_event(WsEvent::ParticipantUpdated(agent), &tx)
        .await;
    client
        .handle_incoming_event(WsEvent::DecisionUpdated(revision(&second)), &tx)
        .await;
    drop(client.projection_writes.lock().await);
    assert_eq!(fs::read_to_string(index)?, "unchanged");
    assert!(rx.try_recv().is_err());
    Ok(())
}
