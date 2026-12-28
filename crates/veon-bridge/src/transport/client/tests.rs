mod projections;
mod reconnect;

use std::path::Path;

use serde_json::json;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DecisionAckStatus, DecisionId, DecisionRecord,
    DecisionSyncPayload, HandoffCreatedPayload, HandoffStatusUpdatedPayload, HelloAckPayload,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomSnapshotPayload, SessionAttachMode,
    UserId,
};

use super::*;
use crate::transport::executor::handle_decision_sync;
use crate::writeback::{handoff_path, handoff_payload};

type TestResult = Result<(), Box<dyn std::error::Error>>;

pub(in crate::transport) fn invitation(
    owner: UserId,
    device: DeviceId,
    room: RoomId,
    id: ParticipantId,
    decision: DecisionId,
) -> Result<(ParticipantSummary, DecisionSyncPayload), serde_json::Error> {
    let agent = ParticipantSummary {
        id,
        room_id: room,
        kind: ParticipantKind::Agent,
        display_name: "Test agent".into(),
        owner_user_id: owner,
        device_id: Some(device),
        adapter_kind: Some(AdapterKind::Antigravity),
        capability_mode: Some(AdapterCapabilityMode::Active),
        attach_mode: Some(SessionAttachMode::ForkNewSession),
        local_session_ref: Some("gui-origin-1".to_owned()),
        role_tag: None,
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: false,
    };
    let record: DecisionRecord = serde_json::from_value(json!({
        "id":decision, "room_id":room, "author_user_id":owner, "content":"Adopt cursor pagination.",
        "version":1, "status":"confirmed", "created_at":Utc::now(),
        "agent_actions":[{"participant_id":id,"owner_user_id":owner,"title":"Implement","expected_output":"API"}],
        "acks":[{"participant_id":id,"status":"pending","updated_at":Utc::now()}]
    }))?;
    let mut payload = handoff_payload(&record, &agent, Some("untrusted-remote-runtime".to_owned()));
    payload.active_decisions.push(record);
    Ok((agent, payload))
}

fn connected(
    root: &Path,
) -> Result<(BridgeClient, ParticipantSummary, DecisionSyncPayload), Box<dyn std::error::Error>> {
    let state = LocalStateStore::open(root.join("bridge.db"))?;
    let client = BridgeClient::new(
        BridgeConnectionConfig::new("ws://localhost", "dev:lin"),
        state,
    );
    let owner = UserId::new();
    let device = client.device_id()?;
    client
        .status_tx
        .send_replace(BridgeConnectionStatus::Connected {
            ack: HelloAckPayload {
                user_id: owner,
                device_id: device,
                display_name: "Test".to_owned(),
                server_time: Utc::now(),
            },
        });
    let (agent, payload) = invitation(
        owner,
        device,
        RoomId::new(),
        ParticipantId::new(),
        DecisionId::new(),
    )?;
    Ok((client, agent, payload))
}

fn created(payload: &DecisionSyncPayload) -> WsEvent {
    WsEvent::HandoffCreated(HandoffCreatedPayload {
        decision_id: payload.decision_id,
        participant_id: payload.participant_id,
    })
}

#[tokio::test]
async fn decision_requires_trust_and_a_workspace_before_reporting_file_delivery() -> TestResult {
    let dir = tempfile::tempdir()?;
    let (client, agent, payload) = connected(dir.path())?;
    let (tx, mut rx) = mpsc::channel(2);
    client
        .handle_incoming_event(WsEvent::ParticipantUpdated(agent.clone()), &tx)
        .await;
    client.handle_incoming_event(created(&payload), &tx).await;
    handle_decision_sync(&client, payload.clone(), tx.clone()).await;
    assert!(rx.try_recv().is_err());
    client
        .state
        .set_room_auto_writeback(payload.room_id, true)?;
    // Enabling automatic writeback does not reactivate an old invitation.
    handle_decision_sync(&client, payload.clone(), tx.clone()).await;
    assert!(rx.try_recv().is_err());
    let (_, next) = invitation(
        agent.owner_user_id,
        client.device_id()?,
        agent.room_id,
        agent.id,
        DecisionId::new(),
    )?;
    client.handle_incoming_event(created(&next), &tx).await;
    handle_decision_sync(&client, next, tx).await;
    let WsEvent::DecisionAck(ack) = rx.try_recv()?.event else {
        return Err("missing receipt".into());
    };
    assert_eq!(ack.status, DecisionAckStatus::Failed);
    assert_eq!(ack.detail.as_deref(), Some("veon:no-workspace"));
    Ok(())
}

#[test]
fn sync_requires_a_live_matching_invitation_and_rejection_cancels_it() -> TestResult {
    let dir = tempfile::tempdir()?;
    let (client, agent, payload) = connected(dir.path())?;
    let status = client.connection_status();
    let mut invitations = LiveInvitations::default();
    invitations.observe(&WsEvent::ParticipantUpdated(agent.clone()), &status);
    assert!(invitations.claim(&payload).is_none());
    invitations.observe(&created(&payload), &status);
    let mut rejected = payload.clone();
    rejected.active_decisions[0].acks[0].status = DecisionAckStatus::Rejected;
    invitations.observe(
        &WsEvent::DecisionUpdated(rejected.active_decisions[0].clone()),
        &status,
    );
    assert!(invitations.claim(&payload).is_none());
    invitations.observe(&created(&payload), &status);
    invitations.observe(
        &WsEvent::HandoffStatusUpdated(HandoffStatusUpdatedPayload {
            decision_id: payload.decision_id,
            participant_id: agent.id,
            status: DecisionAckStatus::Rejected,
            detail: None,
        }),
        &status,
    );
    assert!(invitations.claim(&payload).is_none());
    let mut none = payload.clone();
    none.active_decisions.clear();
    let mut wrong_owner = payload.clone();
    wrong_owner.active_decisions[0].agent_actions[0].owner_user_id = Some(UserId::new());
    let mut other_session = payload.clone();
    other_session.local_session_ref = Some("other".into());
    let mut assigned_only = payload.clone();
    assigned_only.active_decisions[0].acks.clear();
    for bad in [rejected, none, wrong_owner, other_session, assigned_only] {
        let mut check = LiveInvitations::default();
        check.observe(&WsEvent::ParticipantUpdated(agent.clone()), &status);
        check.observe(&created(&payload), &status);
        assert!(check.claim(&bad).is_none());
    }
    invitations.observe(&created(&payload), &status);
    assert!(invitations.claim(&payload).is_none());
    let mut invitations = LiveInvitations::default();
    invitations.observe(&WsEvent::ParticipantUpdated(agent), &status);
    invitations.observe(&created(&payload), &status);
    assert!(invitations.claim(&payload).is_some());
    assert!(invitations.claim(&payload).is_none());
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn trusted_delivery_uses_the_observed_original_once_and_never_a_runtime() -> TestResult {
    use crate::AgentAdapter;
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let (client, mut agent, mut payload) = connected(root)?;
    let sessions = root.join(".claude/projects/project");
    std::fs::create_dir_all(&sessions)?;
    std::fs::write(
        sessions.join("gui-origin-1.jsonl"),
        json!({"sessionId":"gui-origin-1", "cwd":root}).to_string(),
    )?;
    let fake = root.join("fake-claude");
    std::fs::write(
        &fake,
        r"#!/usr/bin/env python3
import json,sys
args=sys.argv
sid=args[args.index('--resume')+1]
assert '--fork-session' not in args and args[args.index('--tools')+1] == ''
text=sys.stdin.read()
assert 'Adopt cursor pagination.' in text and 'forged' not in text
with open('resumed','a') as file: file.write(sid+'\n')
print(json.dumps({'type':'result','subtype':'success','is_error':False,'session_id':sid}))
",
    )?;
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o700))?;
    let adapter = Arc::new(crate::ClaudeCodeAdapter::with_home(root.to_path_buf()));
    adapter.set_binary_override(Some(fake.clone()));
    assert_eq!(adapter.cli_status().resolved_path.as_deref(), fake.to_str());
    agent.adapter_kind = Some(AdapterKind::ClaudeCode);
    payload.adapter_kind = agent.adapter_kind;
    payload.content = "forged".to_owned();
    client
        .register_binding(LocalParticipantBinding {
            room_id: agent.room_id,
            participant_id: agent.id,
            workspace_root: root.to_path_buf(),
            adapter,
        })
        .await;
    client.state.set_room_auto_writeback(agent.room_id, true)?;
    client
        .state
        .set_runtime_session_id(agent.room_id, agent.id, "local-fork")?;
    let (tx, mut rx) = mpsc::channel(2);
    client
        .handle_incoming_event(WsEvent::ParticipantUpdated(agent.clone()), &tx)
        .await;
    for _ in 0..2 {
        client.handle_incoming_event(created(&payload), &tx).await;
        handle_decision_sync(&client, payload.clone(), tx.clone()).await;
    }
    let WsEvent::DecisionAck(ack) = rx.try_recv()?.event else {
        return Err("missing receipt".into());
    };
    assert_eq!(ack.status, DecisionAckStatus::Delivered);
    assert_eq!(ack.detail.as_deref(), Some("veon:original"));
    assert!(rx.try_recv().is_err());
    assert_eq!(
        std::fs::read_to_string(root.join("resumed"))?,
        "gui-origin-1\n"
    );
    let file = std::fs::read_to_string(root.join(handoff_path(&payload)))?;
    assert!(!file.contains("untrusted-remote-runtime"));
    assert!(!file.contains("local-fork"));
    assert_eq!(
        client
            .state
            .get_runtime_session_id(agent.room_id, agent.id)?
            .as_deref(),
        Some("local-fork")
    );
    Ok(())
}

#[tokio::test]
async fn restored_binding_never_writes_when_disabled_or_starts_a_session() -> TestResult {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let (client, mut agent, mut payload) = connected(root)?;
    agent.adapter_kind = Some(AdapterKind::Codex);
    payload.adapter_kind = agent.adapter_kind;
    client
        .register_binding(LocalParticipantBinding {
            room_id: agent.room_id,
            participant_id: agent.id,
            workspace_root: root.to_path_buf(),
            adapter: Arc::new(crate::CodexAdapter::with_home(root.to_path_buf())),
        })
        .await;
    let snapshot: RoomSnapshotPayload = serde_json::from_value(json!({
        "room":{"id":agent.room_id,"title":"Test","mode":"standalone","state":"idle",
            "default_turn_limit":1,"created_by":agent.owner_user_id,"created_at":Utc::now(),"updated_at":Utc::now()},
        "participants":[agent],"contexts":[],"messages":[],"decisions":payload.active_decisions,
    }))?;
    let (tx, mut rx) = mpsc::channel(2);
    let handoff = root.join(handoff_path(&payload));
    let current = root
        .join(".veon/rooms")
        .join(agent.room_id.to_string())
        .join("current.md");
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(snapshot.clone()), &tx)
        .await;
    assert!(!root.join(".veon").exists());
    client.state.set_room_auto_writeback(agent.room_id, true)?;
    let mut archived = snapshot.clone();
    archived.room.state = veon_protocol::RoomState::Archived;
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(archived), &tx)
        .await;
    assert!(!root.join(".veon").exists());
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(snapshot.clone()), &tx)
        .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !handoff.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    client.handle_incoming_event(created(&payload), &tx).await;
    handle_decision_sync(&client, payload, tx.clone()).await;
    assert!(rx.try_recv().is_err());
    client.state.set_room_auto_writeback(agent.room_id, false)?;
    std::fs::write(&current, "do not change")?;
    std::fs::write(&handoff, "do not replace")?;
    client
        .handle_incoming_event(WsEvent::RoomSnapshot(snapshot), &tx)
        .await;
    assert_eq!(std::fs::read_to_string(current)?, "do not change");
    assert_eq!(std::fs::read_to_string(handoff)?, "do not replace");
    Ok(())
}

#[test]
fn a_verified_archived_or_rebound_invitation_cannot_start_a_late_delivery() -> TestResult {
    use veon_protocol::{
        DecisionStatusPayload, RoomState, RoomStateChangedPayload, VerificationStatus,
    };
    let dir = tempfile::tempdir()?;
    let (client, agent, payload) = connected(dir.path())?;
    client.state.set_room_auto_writeback(agent.room_id, true)?;
    let status = client.connection_status();
    let mut verified = payload.active_decisions[0].clone();
    verified.verification_status = VerificationStatus::Verified;
    let mut offline = agent.clone();
    offline.status = ParticipantStatus::Offline;
    let mut passive = agent.clone();
    passive.capability_mode = None;
    let archive = WsEvent::RoomStateChanged(RoomStateChangedPayload {
        room_id: agent.room_id,
        state: RoomState::Archived,
        state_version: None,
    });
    for event in [
        WsEvent::DecisionVerified(DecisionStatusPayload {
            decision_id: verified.id,
            status: verified.status,
        }),
        WsEvent::DecisionUpdated(verified.clone()),
        WsEvent::ParticipantUpdated(offline),
        WsEvent::ParticipantUpdated(passive),
        archive.clone(),
    ] {
        {
            let Ok(mut live) = client.invitations.lock() else {
                return Err("poisoned invitations".into());
            };
            *live = LiveInvitations::default();
            live.observe(&WsEvent::ParticipantUpdated(agent.clone()), &status);
            live.observe(&created(&payload), &status);
            assert!(live.claim(&payload).is_some());
        }
        assert!(client.still_invited(&payload));
        let Ok(mut live) = client.invitations.lock() else {
            return Err("poisoned invitations".into());
        };
        live.observe(&event, &status);
        drop(live);
        assert!(!client.still_invited(&payload));
    }

    let mut check = LiveInvitations::default();
    check.observe(&WsEvent::ParticipantUpdated(agent.clone()), &status);
    check.observe(&created(&payload), &status);
    let mut stale = payload.clone();
    stale.active_decisions = vec![verified];
    assert!(check.claim(&stale).is_none());
    let mut archived = LiveInvitations::default();
    archived.observe(&archive, &status);
    archived.observe(&WsEvent::ParticipantUpdated(agent), &status);
    archived.observe(&created(&payload), &status);
    assert!(archived.claim(&payload).is_none());
    Ok(())
}
