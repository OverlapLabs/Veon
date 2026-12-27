use chrono::Utc;
use veon_protocol::{
    AdapterKind, AgentActionItem, DecisionAckStatus, DecisionId, DecisionKind, DecisionStatus,
    MessageId, ParticipantId, RejectedOption, RoomId, SessionAttachMode, UserId,
    VerificationStatus,
};

use super::*;

#[test]
fn writes_participant_handoffs_and_public_contract_in_shared_workspace()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let source_message_id = MessageId::new();
    let my_agent = ParticipantId::new();
    let teammate_agent = ParticipantId::new();
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: RoomId::new(),
        participant_id: my_agent,
        local_session_ref: Some("codex-thread-123".to_owned()),
        attach_mode: SessionAttachMode::ForkNewSession,
        title: "Cursor Pagination Contract".to_owned(),
        content: "就按这个结果".to_owned(),
        source_message_ids: vec![source_message_id],
        selected_proposals: vec!["Use next_cursor after page 1.".to_owned()],
        discussion_summary: "- Codex: The endpoint already returns a cursor.".to_owned(),
        agent_conclusions: vec!["Codex: Preserve total on the first page.".to_owned()],
        referenced_files: vec!["api/feed.ts".to_owned()],
        runtime_session_ref: Some("codex-fork-456".to_owned()),
        adapter_kind: Some(AdapterKind::Codex),
        rejected_options: vec![RejectedOption {
            option: "Offset pagination".to_owned(),
            reason: "Drifts on live inserts".to_owned(),
        }],
        agent_actions: vec![
            AgentActionItem {
                participant_id: Some(my_agent),
                owner_user_id: Some(UserId::new()),
                title: "Implement server cursor".to_owned(),
                target_modules: vec!["crates/veon-server".to_owned()],
                expected_output: "Cursor API".to_owned(),
                boundary: Some("Keep protocol additive".to_owned()),
            },
            AgentActionItem {
                participant_id: Some(teammate_agent),
                owner_user_id: Some(UserId::new()),
                title: "Update desktop feed".to_owned(),
                target_modules: vec!["apps/desktop/src".to_owned()],
                expected_output: "Infinite scroll".to_owned(),
                boundary: None,
            },
            AgentActionItem {
                participant_id: None,
                owner_user_id: None,
                title: "Unassigned action".to_owned(),
                target_modules: vec!["orphan_module".to_owned()],
                expected_output: "Discuss".to_owned(),
                boundary: None,
            },
        ],
        ..Default::default()
    };

    let path = write_decision_file(dir.path(), &payload)?;
    assert_eq!(path, dir.path().join(handoff_path(&payload)));
    let room = room_dir(dir.path(), payload.room_id);
    let contract = room.join(format!("decisions/{}/v1.md", payload.decision_id));
    let public_before = fs::read_to_string(&contract)?;
    let current_before = fs::read_to_string(room.join("current.md"))?;
    let mut teammate = payload.clone();
    teammate.participant_id = teammate_agent;
    teammate.local_session_ref = Some("colleague-session".to_owned());
    teammate.runtime_session_ref = None;
    let other_path = write_decision_file(dir.path(), &teammate)?;
    assert_ne!(path, other_path);
    let other = fs::read_to_string(&other_path)?;
    assert!(other.contains("Update desktop feed"));
    assert!(!other.contains("Implement server cursor"));
    assert!(!other.contains("Unassigned action"));
    assert!(!other.contains("orphan_module"));
    assert!(!other.contains("codex-thread-123"));
    assert_eq!(fs::read_to_string(&contract)?, public_before);
    assert_eq!(fs::read_to_string(room.join("current.md"))?, current_before);
    for public in [&public_before, &current_before] {
        assert!(public.contains("就按这个结果"));
        assert!(!public.contains("Implement server cursor"));
        assert!(!public.contains("Update desktop feed"));
        assert!(!public.contains("codex-"));
        assert!(!public.contains(&my_agent.to_string()));
    }
    let body = fs::read_to_string(&path)?;
    assert!(body.contains("1. 团队公共契约"));
    assert!(body.contains("2. 明确否决项与约束"));
    assert!(body.contains("Offset pagination"));
    assert!(body.contains("3. 仅属于当前 Agent 的行动清单"));
    assert!(body.contains("Implement server cursor"));
    assert!(!body.contains("Update desktop feed"));
    assert!(body.contains(&handoff_path(&payload)));
    assert!(body.contains("4. 其他成员 / Agent 的改动边界"));
    assert!(body.contains("请勿越界修改"));
    assert!(body.contains("apps/desktop/src"));
    assert!(!body.contains("Unassigned action"));
    assert!(!body.contains("orphan_module"));
    assert!(body.contains("codex exec resume codex-thread-123"));
    assert!(!body.contains("codex exec resume codex-fork-456"));
    Ok(())
}

#[test]
fn rebuild_room_projections_excludes_superseded_decisions() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = tempfile::tempdir()?;
    let room_id = RoomId::new();
    let pid = ParticipantId::new();
    let make = |version, title: &str, status| record(room_id, version, title, status);
    let current_path = rebuild_room_projections(
        dir.path(),
        room_id,
        pid,
        &[
            make(1, "Superseded Old Plan", DecisionStatus::Superseded),
            make(2, "Active New Plan", DecisionStatus::Confirmed),
        ],
    )?;
    let content = fs::read_to_string(current_path)?;
    assert!(content.contains("Active New Plan"));
    assert!(!content.contains("Superseded Old Plan"));
    Ok(())
}

#[test]
fn does_not_offer_gui_id_as_agy_resume_command() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: RoomId::new(),
        participant_id: ParticipantId::new(),
        local_session_ref: Some("gui-origin-123".to_owned()),
        attach_mode: SessionAttachMode::ForkNewSession,
        content: "Use the agreed API contract.".to_owned(),
        runtime_session_ref: None,
        adapter_kind: Some(AdapterKind::Antigravity),
        ..Default::default()
    };

    let body = fs::read_to_string(write_decision_file(dir.path(), &payload)?)?;
    assert!(body.contains("use the selected session surface"));
    assert!(!body.contains("agy --resume gui-origin-123"));
    Ok(())
}

fn record(room_id: RoomId, version: u32, title: &str, status: DecisionStatus) -> DecisionRecord {
    let uid = UserId::new();
    let now = Utc::now();
    DecisionRecord {
        id: DecisionId::new(),
        room_id,
        author_user_id: uid,
        title: title.to_owned(),
        content: format!("Body for {title}"),
        decision_kind: DecisionKind::Implementation,
        source_message_ids: Vec::new(),
        selected_proposals: Vec::new(),
        discussion_summary: String::new(),
        agent_conclusions: Vec::new(),
        referenced_files: Vec::new(),
        version,
        status,
        rejected_options: Vec::new(),
        agent_actions: Vec::new(),
        source_checkpoint_id: None,
        evidence_refs: Vec::new(),
        evidences: Vec::new(),
        ai_provenance: None,
        supersedes_decision_id: None,
        required_approver_user_ids: Vec::new(),
        approved_by_user_ids: Vec::new(),
        confirmed_by_user_id: Some(uid),
        confirmed_at: Some(now),
        emergency_override: false,
        emergency_reason: None,
        verification_status: VerificationStatus::Unknown,
        created_at: now,
        acks: Vec::new(),
    }
}

fn sync_payload(decision: &DecisionRecord, participant_id: ParticipantId) -> DecisionSyncPayload {
    DecisionSyncPayload {
        participant_id,
        room_id: decision.room_id,
        decision_id: decision.id,
        title: decision.title.clone(),
        content: decision.content.clone(),
        version: decision.version,
        status: decision.status,
        agent_actions: decision.agent_actions.clone(),
        active_decisions: vec![decision.clone()],
        ..Default::default()
    }
}

fn invite(decision: &mut DecisionRecord, id: ParticipantId, status: DecisionAckStatus) {
    decision.agent_actions.push(AgentActionItem {
        participant_id: Some(id),
        owner_user_id: Some(UserId::new()),
        title: "对齐分页口径".to_owned(),
        target_modules: Vec::new(),
        expected_output: "确认".to_owned(),
        boundary: None,
    });
    decision.acks.push(veon_protocol::DecisionAck {
        participant_id: id,
        status,
        detail: None,
        updated_at: Utc::now(),
    });
}

#[test]
fn assignments_without_a_unique_invitation_never_create_a_handoff()
-> Result<(), Box<dyn std::error::Error>> {
    let workspace = tempfile::tempdir()?;
    let room = RoomId::new();
    let id = ParticipantId::new();
    let mut decision = record(room, 1, "只确认，不交接", DecisionStatus::Confirmed);
    invite(&mut decision, id, DecisionAckStatus::Pending);
    let mut invalid = Vec::new();
    let mut missing = decision.clone();
    missing.acks.clear();
    invalid.push(missing);
    let mut refused = decision.clone();
    refused.acks[0].status = DecisionAckStatus::Rejected;
    invalid.push(refused.clone());
    refused.acks.extend(decision.acks.clone());
    invalid.push(refused);
    let mut ownerless = decision.clone();
    ownerless.agent_actions[0].owner_user_id = None;
    invalid.push(ownerless);
    decision.agent_actions.clear();
    invalid.push(decision);
    for record in invalid {
        let payload = sync_payload(&record, id);
        assert!(write_decision_file(workspace.path(), &payload).is_err());
        rebuild_room_projections(workspace.path(), room, id, &[record])?;
        assert!(!workspace.path().join(handoff_path(&payload)).exists());
    }
    Ok(())
}

#[test]
fn concurrent_chinese_decisions_survive_revision_and_replay()
-> Result<(), Box<dyn std::error::Error>> {
    let workspace = tempfile::tempdir()?;
    let room = RoomId::new();
    let dir = room_dir(workspace.path(), room);
    let a = ParticipantId::new();
    let b = ParticipantId::new();
    let first = record(room, 1, "改用页码", DecisionStatus::Confirmed);
    let mut second = record(room, 1, "共用缓存", DecisionStatus::Confirmed);
    for id in [a, b] {
        invite(&mut second, id, DecisionAckStatus::Pending);
    }
    let mut payload_a = sync_payload(&second, a);
    payload_a.active_decisions.push(first.clone());
    let mut payload_b = payload_a.clone();
    payload_b.participant_id = b;
    std::thread::scope(|scope| -> Result<(), BridgeError> {
        let worker = scope.spawn(|| write_decision_file(workspace.path(), &payload_a));
        let other = write_decision_file(workspace.path(), &payload_b)?;
        let mine = worker
            .join()
            .map_err(|_| BridgeError::Internal("sync panicked".into()))??;
        assert_ne!(mine, other);
        Ok(())
    })?;
    let v1 = dir.join(format!("decisions/{}/v1.md", first.id));
    assert!(fs::read_to_string(&v1)?.contains("改用页码"));
    assert!(dir.join(format!("decisions/{}/v1.md", second.id)).exists());
    let current = dir.join("current.md");
    assert!(fs::read_to_string(&current)?.contains("改用页码"));
    let mut revision = record(room, 2, "改用游标", DecisionStatus::Confirmed);
    for id in [a, b] {
        invite(&mut revision, id, DecisionAckStatus::Pending);
    }
    revision.supersedes_decision_id = Some(first.id);
    revision.confirmed_at = second.confirmed_at.map(|ts| ts + chrono::Duration::days(1));
    let mut revised = sync_payload(&revision, a);
    revised.active_decisions.push(second.clone());
    revised
        .active_decisions
        .push(record(room, 1, "草案", DecisionStatus::Draft));
    for id in [a, b] {
        revised.participant_id = id;
        let path = write_decision_file(workspace.path(), &revised)?;
        assert!(path.exists());
        assert!(resume_instruction(&revised).contains(&handoff_path(&revised)));
        assert!(fs::read_to_string(path)?.contains(&format!("decisions/{}/v2.md", revision.id)));
    }
    assert!(write_decision_file(workspace.path(), &payload_b).is_err());
    assert!(fs::read_to_string(v1)?.contains("改用页码"));
    let content = fs::read_to_string(&current)?;
    assert!(content.contains("改用游标"));
    assert!(content.contains("共用缓存"));
    assert!(content.contains(&format!("已替代决策 `{}`", first.id)));
    assert!(!content.contains("改用页码"));
    assert!(!content.contains("草案"));
    Ok(())
}

#[test]
fn rebuild_is_targeted_and_restores_only_confirmed_assignments()
-> Result<(), Box<dyn std::error::Error>> {
    let workspace = tempfile::tempdir()?;
    let room = RoomId::new();
    let a = ParticipantId::new();
    let b = ParticipantId::new();
    let mut decision = record(room, 1, "保留契约", DecisionStatus::Confirmed);
    invite(&mut decision, a, DecisionAckStatus::Adopted);
    invite(&mut decision, b, DecisionAckStatus::Rejected);
    let old = record(room, 1, "旧契约", DecisionStatus::Superseded);
    let draft = record(room, 1, "待确认", DecisionStatus::Draft);
    assert!(write_decision_file(workspace.path(), &sync_payload(&draft, a)).is_err());
    assert!(write_decision_file(workspace.path(), &sync_payload(&old, a)).is_err());
    for participant in [a, b] {
        rebuild_room_projections(
            workspace.path(),
            room,
            participant,
            &[old.clone(), draft.clone(), decision.clone()],
        )?;
    }
    assert!(
        workspace
            .path()
            .join(handoff_path(&sync_payload(&decision, a)))
            .exists()
    );
    assert!(
        !workspace
            .path()
            .join(handoff_path(&sync_payload(&decision, b)))
            .exists()
    );
    let dir = room_dir(workspace.path(), room);
    assert!(dir.join(format!("decisions/{}/v1.md", old.id)).exists());
    assert!(!dir.join(format!("decisions/{}/v1.md", draft.id)).exists());
    Ok(())
}
