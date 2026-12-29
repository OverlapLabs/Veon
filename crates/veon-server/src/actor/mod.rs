mod checkpoints;
mod command;
mod decision_context;
mod decision_lifecycle;
mod decisions;
mod drafts;
mod effects;
mod governance;
mod handle;
mod handoffs;
mod mentions;
mod messages;
mod registry;
mod replies;
mod restore;
mod reviewed;
mod runtime;
mod snapshot;
mod turn_context;
mod turns;
mod verification;

pub use command::RoomCommand;
pub use command::SnapshotQuery;
pub use handle::RoomActorHandle;
pub use registry::{RoomInvite, RoomRegistry};

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, AgentActionItem, ConfirmDecisionRequest, ContextPacket,
        ContextPacketId, DEFAULT_TURN_LIMIT, DecisionAckPayload, DecisionAckStatus, DeviceId,
        MessageAttachment, MessageKind, OrchestratorError, ParticipantId, ParticipantKind,
        ParticipantStatus, ParticipantSummary, RoomId, RoomMessage, RoomMode, RoomState,
        SessionAttachMode, TurnAbortReason, TurnDonePayload, TurnStatusPayload,
        UpsertDecisionDraftRequest, UserId, WsEvent,
    };

    use super::*;
    use crate::error::ServerError;

    fn human_task(id: &str, owner: UserId) -> AgentActionItem {
        AgentActionItem {
            id: Some(id.into()),
            title: id.into(),
            owner_user_id: Some(owner),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn assignments_keep_their_own_assessments_and_blockers() -> Result<(), ServerError> {
        use veon_protocol::{
            AddEvidenceRequest, AssignmentRef, CheckpointKind, CreateCheckpointRequest,
            VerificationStatus::{Failed, Pending, Verified},
            VerifyDecisionRequest,
        };
        let (lin, zhou) = (UserId::new(), UserId::new());
        let room = RoomRegistry::new()
            .create_room("Review".into(), RoomMode::Standalone, 2, lin)
            .await?;
        for (user, name) in [(lin, "Lin"), (zhou, "Zhou")] {
            room.upsert_participant(make_human(room.room_id(), user, name))
                .await?;
        }
        let draft = room
            .upsert_decision_draft(
                lin,
                UpsertDecisionDraftRequest {
                    content: "Cursor".into(),
                    agent_actions: vec![human_task("backend", lin), human_task("ios", zhou)],
                    ..Default::default()
                },
            )
            .await?;
        let d = room.confirm_decision(lin, draft.id, invite(&[])).await?;
        let assess = |user, id: Option<&str>, outcome| {
            room.verify_decision(
                user,
                d.id,
                VerifyDecisionRequest {
                    expected_evidence_count: None,
                    evidences: vec![AddEvidenceRequest {
                        kind: "test".into(),
                        reference: "test/run".into(),
                        summary: "checked".into(),
                        assignment_id: id.map(str::to_owned),
                        verification_status: outcome,
                    }],
                },
            )
        };
        let block = room
            .create_checkpoint(CreateCheckpointRequest {
                title: "API".into(),
                summary: "No server".into(),
                kind: CheckpointKind::Blocked,
                assignment: Some(AssignmentRef {
                    decision_id: d.id,
                    assignment_id: "backend".into(),
                }),
                discussion_review: None,
                source_message_ids: vec![],
                ai_provenance: None,
            })
            .await?;
        assert!(assess(lin, None, Some(Verified)).await.is_err());
        assert!(assess(lin, Some("missing"), Some(Verified)).await.is_err());
        assert!(assess(zhou, Some("ios"), Some(Verified)).await.is_err());
        assert!(assess(zhou, Some("backend"), Some(Pending)).await.is_err());
        assert_eq!(
            assess(zhou, Some("ios"), None).await?.verification_status,
            Pending
        );
        assert_eq!(
            assess(lin, Some("ios"), Some(Verified))
                .await?
                .verification_status,
            Pending
        );
        assert!(assess(lin, Some("backend"), Some(Verified)).await.is_err());
        room.resolve_checkpoint(block.id).await?;
        assert_eq!(
            assess(lin, Some("backend"), Some(Verified))
                .await?
                .verification_status,
            Verified
        );
        assert_eq!(
            assess(lin, Some("ios"), Some(Failed))
                .await?
                .verification_status,
            Failed
        );
        assert_eq!(
            assess(lin, Some("backend"), Some(Verified))
                .await?
                .verification_status,
            Failed
        );
        assert_eq!(
            assess(lin, Some("ios"), Some(Verified))
                .await?
                .verification_status,
            Verified
        );
        Ok(())
    }

    fn make_agent(
        room_id: RoomId,
        owner_user_id: UserId,
        device_id: DeviceId,
        name: &str,
        adapter: AdapterKind,
    ) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Agent,
            display_name: name.to_owned(),
            owner_user_id,
            device_id: Some(device_id),
            adapter_kind: Some(adapter),
            capability_mode: Some(AdapterCapabilityMode::Active),
            attach_mode: Some(SessionAttachMode::ContinueInPlace),
            local_session_ref: Some(format!("session-{name}")),
            role_tag: Some("backend".to_owned()),
            model: None,
            reasoning_effort: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        }
    }

    fn make_context(
        room_id: RoomId,
        participant_id: ParticipantId,
        summary: &str,
    ) -> ContextPacket {
        ContextPacket {
            id: ContextPacketId::new(),
            room_id,
            participant_id,
            version: 1,
            summary: summary.to_owned(),
            goal: summary.to_owned(),
            findings: vec!["verified locally".to_owned()],
            contracts: vec!["GET /feed -> { total, next_cursor }".to_owned()],
            rejected_options: Vec::new(),
            open_questions: Vec::new(),
            assumptions: vec!["client sends cursor".to_owned()],
            files: vec!["api/feed.ts".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("main".to_owned()),
            repo_identifier: None,
            head_commit: None,
            dirty_files: Vec::new(),
            local_session_ref: None,
            source_session_updated_at: None,
            last_handoff_at: None,
            test_status: None,
            build_status: None,
            captured_at: Utc::now(),
            approved_at: Utc::now(),
        }
    }

    fn make_human(room_id: RoomId, owner_user_id: UserId, name: &str) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Human,
            display_name: name.to_owned(),
            owner_user_id,
            device_id: None,
            adapter_kind: None,
            capability_mode: None,
            attach_mode: None,
            local_session_ref: None,
            role_tag: None,
            model: None,
            reasoning_effort: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        }
    }

    async fn complete_first_agent_turn(
        handle: &RoomActorHandle,
        room_id: RoomId,
        agent: &ParticipantSummary,
    ) -> Result<RoomMessage, ServerError> {
        let mut events = handle.subscribe();
        handle.start_alignment().await?;
        let turn_run_id = loop {
            let envelope = events
                .recv()
                .await
                .map_err(|err| ServerError::Internal(format!("missing turn start: {err}")))?;
            if let WsEvent::TurnStart(start) = envelope.event {
                break start.turn_run_id;
            }
        };
        handle
            .complete_turn(TurnDonePayload {
                turn_run_id,
                room_id,
                participant_id: agent.id,
                content: "Use next_cursor after the first page and keep total unchanged."
                    .to_owned(),
                referenced_files: vec!["api/feed.rs".to_owned()],
                mentions: Vec::new(),
            })
            .await
    }

    #[tokio::test]
    async fn room_actor_runs_two_agent_alignment_and_pauses() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "API Pagination".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let mut rx = handle.subscribe();

        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            zhou,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;
        handle
            .publish_context(make_context(
                room_id,
                agent_a.id,
                "Server switched to cursor",
            ))
            .await?;
        handle
            .publish_context(make_context(
                room_id,
                agent_b.id,
                "Client still sends page=2",
            ))
            .await?;

        handle.start_alignment().await?;

        let mut first_turn_id = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnStart(start) = env.event {
                assert!(start.read_only);
                assert_eq!(start.participant_id, agent_a.id);
                assert_eq!(start.round_index, 1);
                assert_eq!(start.round_limit, 2);
                assert_eq!(start.code_contexts.len(), 2);
                first_turn_id = Some(start.turn_run_id);
            }
        }
        let first_turn_id =
            first_turn_id.ok_or_else(|| ServerError::Internal("missing TurnStart A".into()))?;

        handle
            .relay_turn_status(TurnStatusPayload {
                turn_run_id: first_turn_id,
                room_id,
                participant_id: agent_a.id,
                status_text: "Reading api/feed.ts".to_owned(),
                active_file: Some("api/feed.ts".to_owned()),
            })
            .await?;

        handle
            .complete_turn(TurnDonePayload {
                turn_run_id: first_turn_id,
                room_id,
                participant_id: agent_a.id,
                content: "Server expects cursor. @Claude Code what is sent?".to_owned(),
                referenced_files: vec!["api/feed.ts".to_owned()],
                mentions: vec![agent_b.id],
            })
            .await?;

        let mut second_turn_id = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnStart(start) = env.event {
                assert_eq!(start.participant_id, agent_b.id);
                assert_eq!(start.round_index, 2);
                assert!(
                    start
                        .discussion_messages
                        .iter()
                        .any(|m| m.content.contains("Server expects cursor"))
                );
                second_turn_id = Some(start.turn_run_id);
            }
        }
        let second_turn_id =
            second_turn_id.ok_or_else(|| ServerError::Internal("missing TurnStart B".into()))?;

        handle
            .complete_turn(TurnDonePayload {
                turn_run_id: second_turn_id,
                room_id,
                participant_id: agent_b.id,
                content: "Client sends page=2; I can switch to next_cursor.".to_owned(),
                referenced_files: vec!["useFeed.ts".to_owned()],
                mentions: vec![],
            })
            .await?;

        let snapshot = handle.snapshot(None).await?;
        assert_eq!(snapshot.room.state, RoomState::AwaitingHuman);
        assert!(snapshot.active_turn.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn room_actor_only_dispatches_the_agent_named_by_human() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "Mentioned Agent Only".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            zhou,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b).await?;

        let mut events = handle.subscribe();
        let human_message = handle
            .send_human_message(
                human.id,
                "@Codex, please inspect the feed contract.".to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .await?;
        assert_eq!(human_message.mentions, vec![agent_a.id]);

        let turn = loop {
            let envelope = events
                .recv()
                .await
                .map_err(|err| ServerError::Internal(format!("missing turn start: {err}")))?;
            if let WsEvent::TurnStart(start) = envelope.event {
                break start;
            }
        };
        assert_eq!(turn.participant_id, agent_a.id);

        handle
            .complete_turn(TurnDonePayload {
                turn_run_id: turn.turn_run_id,
                room_id,
                participant_id: agent_a.id,
                content: "The current contract already supports a cursor.".to_owned(),
                referenced_files: Vec::new(),
                mentions: Vec::new(),
            })
            .await?;

        let snapshot = handle.snapshot(None).await?;
        assert_eq!(snapshot.room.state, RoomState::AwaitingHuman);
        assert!(snapshot.active_turn.is_none());
        Ok(())
    }

    fn assignment(agent: &ParticipantSummary) -> AgentActionItem {
        AgentActionItem {
            id: None,
            participant_id: Some(agent.id),
            owner_user_id: Some(agent.owner_user_id),
            title: format!("{} integration", agent.display_name),
            target_modules: vec![format!("{}/feed", agent.display_name)],
            expected_output: "Cursor pagination".into(),
            boundary: None,
            track_in_roadmap: None,
        }
    }

    fn invite(ids: &[ParticipantId]) -> ConfirmDecisionRequest {
        ConfirmDecisionRequest {
            handoff_participant_ids: Some(ids.to_vec()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn room_actor_syncs_decision_and_updates_acks() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "Decision Sync".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            zhou,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;

        let mut unassigned = assignment(&agent_a);
        unassigned.participant_id = None;
        unassigned.owner_user_id = None;
        let draft = handle
            .upsert_decision_draft(
                lin,
                UpsertDecisionDraftRequest {
                    content: "Keep total on page 1, use next_cursor afterwards.".into(),
                    agent_actions: vec![
                        assignment(&agent_a),
                        assignment(&agent_a),
                        assignment(&agent_b),
                        unassigned,
                    ],
                    ..Default::default()
                },
            )
            .await?;
        let mut events = handle.subscribe();
        let decision = handle
            .confirm_decision(lin, draft.id, invite(&[agent_a.id, agent_a.id]))
            .await?;
        assert_eq!(decision.acks.len(), 1);
        assert_eq!(decision.acks[0].participant_id, agent_a.id);
        assert_eq!(decision.acks[0].status, DecisionAckStatus::Pending);
        let mut created = Vec::new();
        let mut synced = Vec::new();
        while let Ok(message) = events.try_recv() {
            match message.event {
                WsEvent::HandoffCreated(h) => created.push(h.participant_id),
                WsEvent::DecisionSync(s) => {
                    synced.push(s.participant_id);
                    assert_eq!(s.agent_actions.len(), 3);
                    assert_eq!(s.agent_actions[0], decision.agent_actions[0]);
                    assert_eq!(s.agent_actions[1], decision.agent_actions[1]);
                    assert!(decision.agent_actions[0].id.is_some());
                    assert_ne!(decision.agent_actions[0].id, decision.agent_actions[1].id);
                    assert_eq!(s.agent_actions[2].participant_id, Some(agent_b.id));
                    assert_eq!(
                        s.agent_actions[2].target_modules,
                        assignment(&agent_b).target_modules
                    );
                    assert_eq!(s.agent_actions[2].expected_output, "");
                    assert_eq!(s.active_decisions[0], decision);
                }
                _ => {}
            }
        }
        assert_eq!(created, [agent_a.id]);
        assert_eq!(synced, [agent_a.id]);
        let uninvited = handle
            .report_decision_ack(DecisionAckPayload {
                decision_id: decision.id,
                room_id,
                participant_id: agent_b.id,
                status: DecisionAckStatus::Adopted,
                detail: None,
            })
            .await;
        assert!(matches!(uninvited, Err(ServerError::InvalidPayload(_))));
        let updated = handle
            .report_decision_ack(DecisionAckPayload {
                decision_id: decision.id,
                room_id,
                participant_id: agent_a.id,
                status: DecisionAckStatus::Delivered,
                detail: Some(".veon/rooms/decision.md".to_owned()),
            })
            .await?;
        assert!(updated.acks.iter().any(|a| {
            a.participant_id == agent_a.id && a.status == DecisionAckStatus::Delivered
        }));
        Ok(())
    }

    #[tokio::test]
    async fn handoffs_require_matching_assignments_before_confirmation() -> Result<(), ServerError>
    {
        let owner = UserId::new();
        let handle = RoomRegistry::new()
            .create_room(
                "Explicit handoffs".into(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                owner,
            )
            .await?;
        let room = handle.room_id();
        let mut agent = make_agent(room, owner, DeviceId::new(), "Codex", AdapterKind::Codex);
        let human = make_human(room, owner, "Lin");
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;
        let mut events = handle.subscribe();
        let v1 = handle
            .create_decision(owner, "Current".into(), vec![])
            .await?;
        assert_eq!(v1.acks.len(), 0);
        while let Ok(message) = events.try_recv() {
            assert!(!matches!(
                message.event,
                WsEvent::HandoffCreated(_) | WsEvent::DecisionSync(_)
            ));
        }
        let mut request = UpsertDecisionDraftRequest {
            content: "Revision".into(),
            supersedes_decision_id: Some(v1.id),
            agent_actions: vec![assignment(&human)],
            ..Default::default()
        };
        let draft = handle.upsert_decision_draft(owner, request.clone()).await?;
        request.decision_id = Some(draft.id);
        let confirm = |id| handle.confirm_decision(owner, draft.id, invite(&[id]));
        assert!(matches!(
            confirm(agent.id).await,
            Err(ServerError::InvalidPayload(_))
        ));
        assert!(matches!(
            confirm(human.id).await,
            Err(ServerError::InvalidPayload(_))
        ));
        for wrong_owner in [None, Some(UserId::new())] {
            let mut task = assignment(&agent);
            task.owner_user_id = wrong_owner;
            request.agent_actions = vec![assignment(&agent), task];
            handle.upsert_decision_draft(owner, request.clone()).await?;
            assert!(matches!(
                confirm(agent.id).await,
                Err(ServerError::InvalidPayload(_))
            ));
        }
        request.agent_actions = vec![assignment(&agent)];
        handle.upsert_decision_draft(owner, request).await?;
        let mixed = handle
            .confirm_decision(owner, draft.id, invite(&[agent.id, ParticipantId::new()]))
            .await;
        assert!(matches!(mixed, Err(ServerError::InvalidPayload(_))));
        for unavailable in [ParticipantStatus::Dormant, ParticipantStatus::Detached] {
            agent.status = unavailable;
            handle.upsert_participant(agent.clone()).await?;
            assert!(matches!(
                confirm(agent.id).await,
                Err(ServerError::InvalidPayload(_))
            ));
        }
        let unchanged = handle.snapshot(None).await?;
        assert_eq!(unchanged.checkpoints.len(), 1);
        assert!(unchanged.decisions.contains(&v1));
        assert!(
            unchanged
                .decisions
                .iter()
                .any(|d| d.id == draft.id && d.status == veon_protocol::DecisionStatus::Draft)
        );
        agent.status = ParticipantStatus::Offline;
        handle.upsert_participant(agent.clone()).await?;
        let accepted = confirm(agent.id).await?;
        assert_eq!(accepted.acks.len(), 1);
        assert_eq!(accepted.acks[0].participant_id, agent.id);
        Ok(())
    }

    #[tokio::test]
    async fn decision_captures_selected_agent_proposal_and_sync_context() -> Result<(), ServerError>
    {
        let registry = RoomRegistry::new();
        let owner = UserId::new();
        let handle = registry
            .create_room(
                "Decision Context".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                owner,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, owner, "Lin");
        let agent = make_agent(room_id, owner, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;
        handle
            .publish_context(make_context(
                room_id,
                agent.id,
                "The API already exposes a cursor.",
            ))
            .await?;
        let human_message = handle
            .send_human_message(
                human.id,
                "Please compare cursor pagination with the current page contract.".to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .await?;

        let agent_message = complete_first_agent_turn(&handle, room_id, &agent).await?;
        let mut events = handle.subscribe();

        let draft = handle
            .upsert_decision_draft(
                owner,
                UpsertDecisionDraftRequest {
                    content: "就按这个方案".into(),
                    source_message_ids: vec![agent_message.id],
                    agent_actions: vec![assignment(&agent)],
                    ..Default::default()
                },
            )
            .await?;
        let decision = handle
            .confirm_decision(owner, draft.id, invite(&[agent.id]))
            .await?;
        assert_eq!(decision.source_message_ids, vec![agent_message.id]);
        assert_eq!(
            decision.selected_proposals,
            vec!["Use next_cursor after the first page and keep total unchanged.".to_owned()]
        );
        assert!(decision.discussion_summary.contains(&human_message.content));
        assert!(
            decision
                .agent_conclusions
                .iter()
                .any(|line| line.contains("Use next_cursor after the first page"))
        );
        assert!(
            decision
                .referenced_files
                .contains(&"api/feed.rs".to_owned())
        );
        assert!(
            decision
                .referenced_files
                .contains(&"api/feed.ts".to_owned())
        );

        let sync = loop {
            let envelope = events
                .recv()
                .await
                .map_err(|err| ServerError::Internal(format!("missing decision sync: {err}")))?;
            if let WsEvent::DecisionSync(payload) = envelope.event {
                break payload;
            }
        };
        assert_eq!(sync.source_message_ids, decision.source_message_ids);
        assert_eq!(sync.selected_proposals, decision.selected_proposals);
        assert_eq!(sync.discussion_summary, decision.discussion_summary);
        assert_eq!(sync.agent_conclusions, decision.agent_conclusions);
        assert_eq!(sync.referenced_files, decision.referenced_files);
        Ok(())
    }

    #[tokio::test]
    async fn human_message_continues_speaking_agent_and_targeted_stop_persists_draft()
    -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Non-Preemptive & Draft Test".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            lin,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;

        let mut rx = handle.subscribe();
        handle.start_alignment().await?;
        let turn_run_id = loop {
            let envelope = rx
                .recv()
                .await
                .map_err(|err| ServerError::Internal(format!("missing turn start: {err}")))?;
            if let WsEvent::TurnStart(start) = envelope.event {
                break start.turn_run_id;
            }
        };

        handle
            .relay_turn_delta(veon_protocol::TurnDeltaPayload {
                turn_run_id,
                room_id,
                participant_id: agent_a.id,
                delta: "I found the root cause in orchestrator.rs.".to_owned(),
            })
            .await?;

        // Human sends a normal chat message while Agent A is streaming:
        // Agent A MUST continue speaking (no TurnAbort), while queued Agent B becomes Deferred.
        let human_msg = handle
            .send_human_message(
                human.id,
                "Let me share a screenshot in a second.".to_owned(),
                vec![],
                vec![],
            )
            .await?;
        let mid_snap = handle.snapshot(None).await?;
        assert_eq!(mid_snap.room.state, RoomState::AgentSpeaking);
        assert_eq!(mid_snap.active_turns.len(), 1);
        assert_eq!(
            mid_snap.active_turns[0].partial_content,
            "I found the root cause in orchestrator.rs."
        );
        assert_eq!(
            mid_snap.queued_turns,
            vec![veon_protocol::QueuedAgentTurn {
                participant_id: agent_b.id,
                state: veon_protocol::AgentQueueState::Deferred,
                trigger_seq: None,
            }]
        );

        // Targeted stop on Agent A aborts only Agent A, persists its partial draft with
        // `is_interrupted = true`, and keeps Agent B deferred for the next round.
        handle
            .manual_stop_target(Some(agent_a.id), Some(turn_run_id))
            .await?;

        let mut saw_manual_abort = false;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnAbort(abort) = env.event {
                assert_eq!(abort.turn_run_id, turn_run_id);
                assert_eq!(abort.reason, TurnAbortReason::ManualStop);
                saw_manual_abort = true;
            }
        }
        assert!(saw_manual_abort);

        let final_snap = handle.snapshot(None).await?;
        assert_eq!(final_snap.room.state, RoomState::AwaitingHuman);
        assert!(final_snap.active_turn.is_none());
        assert_eq!(final_snap.active_turns, Vec::new());
        assert_eq!(final_snap.queued_turns.len(), 1);

        let draft = final_snap
            .messages
            .iter()
            .find(|m| m.turn_run_id == Some(turn_run_id))
            .ok_or_else(|| ServerError::Internal("missing persisted interrupted draft".into()))?;
        assert!(draft.is_interrupted);
        assert_eq!(draft.abort_reason, Some(TurnAbortReason::ManualStop));
        assert_eq!(draft.content, "I found the root cause in orchestrator.rs.");
        assert!(draft.seq > human_msg.seq);
        Ok(())
    }

    #[tokio::test]
    async fn turn_start_carries_agent_runtime_settings() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Runtime Settings Test".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let mut agent = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        agent.model = Some("gpt-5-codex".to_owned());
        agent.reasoning_effort = Some("high".to_owned());
        handle.upsert_participant(human).await?;
        handle.upsert_participant(agent).await?;

        let mut events = handle.subscribe();
        handle.start_alignment().await?;
        loop {
            let envelope = events
                .recv()
                .await
                .map_err(|err| ServerError::Internal(format!("missing turn start: {err}")))?;
            if let WsEvent::TurnStart(start) = envelope.event {
                assert_eq!(start.model.as_deref(), Some("gpt-5-codex"));
                assert_eq!(start.reasoning_effort.as_deref(), Some("high"));
                break;
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn human_image_attachment_roundtrips_for_agent_turns() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Attachment Flow".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;

        let valid_attachment = MessageAttachment {
            file_name: "ui-bug.png".to_owned(),
            mime_type: "image/png".to_owned(),
            data_base64: "AAAA".to_owned(),
            size_bytes: 3,
            width: Some(640),
            height: Some(480),
        };

        // Empty content + empty attachments rejected.
        let empty_err = handle
            .send_human_message(human.id, "   ".to_owned(), Vec::new(), Vec::new())
            .await;
        assert!(matches!(empty_err, Err(ServerError::InvalidPayload(_))));

        // Invalid attachment (SVG) rejected.
        let mut svg_att = valid_attachment.clone();
        svg_att.mime_type = "image/svg+xml".to_owned();
        let svg_err = handle
            .send_human_message(human.id, String::new(), Vec::new(), vec![svg_att])
            .await;
        assert!(matches!(svg_err, Err(ServerError::InvalidPayload(_))));

        // Image-only message succeeds and preserves data in MessageCreated + RoomSnapshot.
        let mut events = handle.subscribe();
        let created = handle
            .send_human_message(
                human.id,
                String::new(),
                vec![agent.id],
                vec![valid_attachment.clone()],
            )
            .await?;
        assert_eq!(created.attachments, vec![valid_attachment.clone()]);

        let snapshot = handle.snapshot(None).await?;
        assert!(
            snapshot
                .messages
                .iter()
                .any(|m| m.id == created.id && m.attachments == vec![valid_attachment.clone()])
        );

        let mut saw_message_created = false;
        let mut saw_turn_start = false;
        while let Ok(env) = events.try_recv() {
            match env.event {
                WsEvent::MessageCreated(msg) if msg.id == created.id => {
                    assert_eq!(msg.attachments, vec![valid_attachment.clone()]);
                    saw_message_created = true;
                }
                WsEvent::TurnStart(start) => {
                    let unread = start
                        .discussion_messages
                        .iter()
                        .find(|m| m.id == created.id)
                        .ok_or_else(|| {
                            ServerError::Internal("missing unread attachment msg".into())
                        })?;
                    assert_eq!(unread.attachments.len(), 1);
                    assert_eq!(unread.attachments[0].file_name, "ui-bug.png");
                    assert_eq!(unread.attachments[0].mime_type, "image/png");
                    assert_eq!(unread.attachments[0].size_bytes, 3);
                    assert_eq!(unread.attachments[0].width, Some(640));
                    assert_eq!(unread.attachments[0].height, Some(480));
                    assert_eq!(
                        unread.attachments[0].data_base64,
                        valid_attachment.data_base64
                    );
                    saw_turn_start = true;
                }
                _ => {}
            }
        }
        assert!(saw_message_created);
        assert!(saw_turn_start);

        let confirm =
            || handle.create_decision(lin, "Fix the layout bug".to_owned(), vec![created.id]);
        assert!(matches!(confirm().await, Err(ServerError::Conflict(_))));
        assert_eq!(handle.snapshot(None).await?.decisions.len(), 0);
        handle.manual_stop().await?;
        let decision = confirm().await?;
        assert_eq!(
            decision.selected_proposals,
            vec!["[附带 1 张图片]".to_owned()]
        );
        Ok(())
    }

    #[tokio::test]
    async fn rementioning_queued_agent_broadcasts_updated_trigger_seq() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Queued Trigger Seq Broadcast".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            lin,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;

        let mut rx = handle.subscribe();
        let msg1 = handle
            .send_human_message(
                human.id,
                "@Codex @Claude Code check queue anchoring".to_owned(),
                vec![agent_a.id, agent_b.id],
                Vec::new(),
            )
            .await?;
        let mut initial_queue = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::RoomQueueUpdated(q) = env.event {
                initial_queue = Some(q.queued_turns);
            }
        }
        assert_eq!(
            initial_queue,
            Some(vec![veon_protocol::QueuedAgentTurn {
                participant_id: agent_b.id,
                state: veon_protocol::AgentQueueState::Queued,
                trigger_seq: Some(msg1.seq),
            }])
        );

        // Re-mentioning already-queued Agent B in a newer message must emit RoomQueueUpdated
        // with the updated trigger_seq even though queue membership/order did not change.
        let msg2 = handle
            .send_human_message(
                human.id,
                "@Claude Code also check the latest comment".to_owned(),
                vec![agent_b.id],
                Vec::new(),
            )
            .await?;
        let mut updated_queue = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::RoomQueueUpdated(q) = env.event {
                updated_queue = Some(q.queued_turns);
            }
        }
        assert_eq!(
            updated_queue,
            Some(vec![veon_protocol::QueuedAgentTurn {
                participant_id: agent_b.id,
                state: veon_protocol::AgentQueueState::Queued,
                trigger_seq: Some(msg2.seq),
            }])
        );
        Ok(())
    }

    #[tokio::test]
    async fn only_a_successful_seal_retires_deferred_turns_and_their_anchors()
    -> Result<(), ServerError> {
        use veon_protocol::{CheckpointKind, CreateCheckpointRequest};

        let owner = UserId::new();
        let handle = RoomRegistry::new()
            .create_room("Seal".into(), RoomMode::Standalone, 1, owner)
            .await?;
        let id = handle.room_id();
        let human = make_human(id, owner, "Lin");
        let first = make_agent(id, owner, DeviceId::new(), "Codex", AdapterKind::Codex);
        let second = make_agent(
            id,
            owner,
            DeviceId::new(),
            "Claude",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(first.clone()).await?;
        handle.upsert_participant(second.clone()).await?;
        handle
            .send_human_message(human.id, "Choose a cursor".into(), vec![], vec![])
            .await?;
        complete_first_agent_turn(&handle, id, &first).await?;
        let pending = handle.snapshot(None).await?.queued_turns;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].participant_id, second.id);
        let checkpoint = |kind| CreateCheckpointRequest {
            assignment: None,
            kind,
            title: "Progress".into(),
            summary: "Use a cursor".into(),
            source_message_ids: vec![],
            discussion_review: None,
            ai_provenance: None,
        };
        handle
            .create_checkpoint(checkpoint(CheckpointKind::Artifact))
            .await?;
        assert_eq!(handle.snapshot(None).await?.queued_turns, pending);
        let mut invalid = checkpoint(CheckpointKind::ManualCheckpoint);
        invalid.title.clear();
        assert!(handle.create_checkpoint(invalid).await.is_err());
        assert_eq!(handle.snapshot(None).await?.queued_turns, pending);

        let mut events = handle.subscribe();
        handle
            .create_checkpoint(checkpoint(CheckpointKind::ManualCheckpoint))
            .await?;
        assert_eq!(handle.snapshot(None).await?.queued_turns.len(), 0);
        let mut cleared = false;
        while let Ok(env) = events.try_recv() {
            if let WsEvent::RoomQueueUpdated(q) = env.event {
                cleared = q.queued_turns.is_empty() && q.active_turns.is_empty();
            }
        }
        assert!(cleared);

        // Even an older client issuing "continue" cannot target the sealed queue.
        handle.continue_alignment(Some(1)).await?;
        let fresh = handle.snapshot(None).await?;
        assert_eq!(fresh.active_turns[0].turn.participant_id, first.id);
        assert_eq!(fresh.active_turns[0].trigger_seq, None);
        handle.manual_stop().await?;
        complete_first_agent_turn(&handle, id, &first).await?;
        let queued = handle.snapshot(None).await?.queued_turns;
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].trigger_seq, None);
        handle
            .create_decision(owner, "Use next_cursor".into(), vec![])
            .await?;
        assert_eq!(handle.snapshot(None).await?.queued_turns.len(), 0);
        Ok(())
    }

    #[tokio::test]
    async fn alignment_in_non_empty_room_seeds_queued_trigger_seq() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Alignment Trigger Anchor".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent_a = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            lin,
            DeviceId::new(),
            "Claude Code",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent_a.clone()).await?;
        handle.upsert_participant(agent_b.clone()).await?;

        let intro = handle
            .send_human_message(
                human.id,
                "Let's align on the API contract.".to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .await?;

        let mut rx = handle.subscribe();
        handle.start_alignment().await?;
        let mut emitted_queue = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::RoomQueueUpdated(q) = env.event {
                emitted_queue = Some(q.queued_turns);
            }
        }
        assert_eq!(
            emitted_queue,
            Some(vec![veon_protocol::QueuedAgentTurn {
                participant_id: agent_b.id,
                state: veon_protocol::AgentQueueState::Queued,
                trigger_seq: Some(intro.seq),
            }])
        );

        let snap = handle.snapshot(None).await?;
        assert_eq!(snap.active_turns.len(), 1);
        assert_eq!(snap.active_turns[0].trigger_seq, Some(intro.seq));
        assert_eq!(
            snap.queued_turns,
            vec![veon_protocol::QueuedAgentTurn {
                participant_id: agent_b.id,
                state: veon_protocol::AgentQueueState::Queued,
                trigger_seq: Some(intro.seq),
            }]
        );
        Ok(())
    }

    #[tokio::test]
    async fn personal_inbox_ignores_paging_and_strips_attachments() -> Result<(), ServerError> {
        let owner = UserId::new();
        let room = RoomRegistry::new()
            .create_room(
                "Chat".into(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                owner,
            )
            .await?;
        let lin = make_human(room.room_id(), owner, "Lin");
        let zhou = make_human(room.room_id(), UserId::new(), "Zhou");
        room.upsert_participant(lin.clone()).await?;
        room.upsert_participant(zhou.clone()).await?;
        let attachment = MessageAttachment {
            file_name: "ui.png".into(),
            mime_type: "image/png".into(),
            data_base64: "AAAA".into(),
            size_bytes: 3,
            width: Some(5),
            height: Some(5),
        };
        let first = room
            .send_human_message(lin.id, "How?".into(), vec![zhou.id], vec![attachment])
            .await?;
        let second = room
            .send_human_message(lin.id, "Why?".into(), vec![zhou.id], vec![])
            .await?;
        let query = SnapshotQuery {
            inbox_for: Some(zhou.id),
            limit: Some(0),
            ..SnapshotQuery::default()
        };
        let snapshot = room.snapshot_query(query).await?;
        assert_eq!(snapshot.messages.len(), 0);
        let view = snapshot
            .reply_inbox
            .ok_or_else(|| ServerError::NotFound("missing inbox".into()))?;
        assert_eq!(view.pending.len(), 2);
        assert!(view.pending.iter().all(|q| q.attachments.is_empty()));
        let answer = room
            .send_human_message_with_reply(zhou.id, "Done".into(), vec![], vec![], Some(first.seq))
            .await?;
        let view = room
            .snapshot_query(query)
            .await?
            .reply_inbox
            .ok_or_else(|| ServerError::NotFound("missing inbox".into()))?;
        assert_eq!(view.through_seq, answer.seq);
        assert_eq!(view.pending, vec![second]);
        assert!(room.snapshot(None).await?.reply_inbox.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn archive_and_unarchive_roundtrip_restores_state_and_messaging()
    -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Unarchive Roundtrip".to_owned(),
                RoomMode::Standalone,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, lin, "Lin");
        let agent = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;

        let archived = handle.archive_room().await?;
        assert_eq!(archived.state, RoomState::Archived);
        let blocked = handle
            .send_human_message(human.id, "blocked".to_owned(), Vec::new(), Vec::new())
            .await;
        assert!(matches!(
            blocked,
            Err(ServerError::Orchestrator(OrchestratorError::RoomArchived))
        ));

        let mut rx = handle.subscribe();
        let restored = handle.unarchive_room().await?;
        assert_eq!(restored.state, RoomState::Idle);

        let mut saw_idle = false;
        let mut saw_system_msg = false;
        while let Ok(env) = rx.try_recv() {
            match env.event {
                WsEvent::RoomStateChanged(ev) if ev.state == RoomState::Idle => saw_idle = true,
                WsEvent::MessageCreated(msg)
                    if msg.kind == MessageKind::System && msg.content == "已取消归档群聊" =>
                {
                    saw_system_msg = true;
                }
                _ => {}
            }
        }
        assert!(saw_idle);
        assert!(saw_system_msg);

        let persisted = registry
            .repository()
            .load_room(room_id)
            .await?
            .ok_or_else(|| ServerError::NotFound("room missing".to_owned()))?;
        assert_eq!(persisted.room.state, RoomState::Idle);

        let idempotent = handle.unarchive_room().await?;
        assert_eq!(idempotent.state, RoomState::Idle);
        let snap = handle.snapshot(None).await?;
        let sys_count = snap
            .messages
            .iter()
            .filter(|m| m.kind == MessageKind::System && m.content == "已取消归档群聊")
            .count();
        assert_eq!(sys_count, 1);

        let msg = handle
            .send_human_message(
                human.id,
                "@Codex resume work".to_owned(),
                vec![agent.id],
                Vec::new(),
            )
            .await?;
        assert_eq!(msg.content, "@Codex resume work");
        let mut granted_agent = None;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnStart(start) = env.event {
                granted_agent = Some(start.participant_id);
            }
        }
        assert_eq!(granted_agent, Some(agent.id));
        Ok(())
    }

    #[tokio::test]
    async fn republishing_l0_in_same_round_updates_context_without_duplicate_context_card()
    -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let owner = UserId::new();
        let handle = registry
            .create_room("In-place L0".to_owned(), RoomMode::Standalone, 4, owner)
            .await?;
        let room_id = handle.room_id();
        let agent = make_agent(room_id, owner, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(agent.clone()).await?;

        let v1 = handle
            .publish_context(make_context(room_id, agent.id, "Quick v1"))
            .await?;
        assert_eq!(v1.version, 1);

        let v2 = handle
            .publish_context(make_context(room_id, agent.id, "Smart v2"))
            .await?;
        assert_eq!(v2.version, 2);

        let snap = handle.snapshot(None).await?;
        let cards: Vec<_> = snap
            .messages
            .iter()
            .filter(|m| {
                m.kind == MessageKind::ContextCard && m.sender_participant_id == Some(agent.id)
            })
            .collect();
        assert_eq!(cards.len(), 1);
        assert_eq!(snap.contexts.len(), 1);
        assert_eq!(snap.contexts[0].version, 2);
        assert_eq!(snap.contexts[0].summary, "Smart v2");
        Ok(())
    }

    #[tokio::test]
    async fn manual_l0_update_preserves_local_session_ref_and_timestamp() -> Result<(), ServerError>
    {
        let registry = RoomRegistry::new();
        let owner = UserId::new();
        let handle = registry
            .create_room("L0 Ref Preserve".to_owned(), RoomMode::Standalone, 4, owner)
            .await?;
        let room_id = handle.room_id();
        let agent = make_agent(
            room_id,
            owner,
            DeviceId::new(),
            "Claude",
            AdapterKind::ClaudeCode,
        );
        handle.upsert_participant(agent.clone()).await?;

        let mut ctx_v1 = make_context(room_id, agent.id, "v1");
        ctx_v1.local_session_ref = Some("session-Claude".to_owned());
        ctx_v1.source_session_updated_at = Some(Utc::now());
        let saved_v1 = handle.publish_context(ctx_v1).await?;

        let mut ctx_v2 = make_context(room_id, agent.id, "v2");
        ctx_v2.local_session_ref = None;
        ctx_v2.source_session_updated_at = None;
        let saved_v2 = handle.publish_context(ctx_v2).await?;
        assert!(matches!(
            handle
                .publish_context_if_current(saved_v1.clone(), Some(saved_v1.version))
                .await,
            Err(ServerError::Conflict(_))
        ));
        assert_eq!(
            saved_v2.local_session_ref.as_deref(),
            Some("session-Claude")
        );
        assert_eq!(
            saved_v2.source_session_updated_at,
            saved_v1.source_session_updated_at
        );
        Ok(())
    }

    async fn recv_turn_start(
        rx: &mut tokio::sync::broadcast::Receiver<veon_protocol::WsEnvelope>,
        expected_participant: ParticipantId,
    ) -> Result<veon_protocol::TurnStartPayload, ServerError> {
        loop {
            let env = rx
                .recv()
                .await
                .map_err(|e| ServerError::Internal(format!("missing turn start: {e}")))?;
            if let WsEvent::TurnStart(start) = env.event
                && start.participant_id == expected_participant
            {
                return Ok(start);
            }
        }
    }

    #[tokio::test]
    async fn detached_context_and_interrupted_draft_are_excluded_from_next_turn()
    -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let owner = UserId::new();
        let handle = registry
            .create_room(
                "Context Consistency".to_owned(),
                RoomMode::Standalone,
                4,
                owner,
            )
            .await?;
        let room_id = handle.room_id();
        let human = make_human(room_id, owner, "Lin");
        let mut agent_a = make_agent(room_id, owner, DeviceId::new(), "Codex", AdapterKind::Codex);
        let agent_b = make_agent(
            room_id,
            owner,
            DeviceId::new(),
            "Claude",
            AdapterKind::ClaudeCode,
        );
        for p in [&human, &agent_a, &agent_b] {
            handle.upsert_participant(p.clone()).await?;
        }
        for (pid, label) in [(agent_a.id, "A context"), (agent_b.id, "B context")] {
            handle
                .publish_context(make_context(room_id, pid, label))
                .await?;
        }

        let mut rx = handle.subscribe();
        let first_snap = handle.snapshot(None).await?;
        handle
            .send_human_message(
                human.id,
                "@Codex check api".to_owned(),
                vec![agent_a.id],
                vec![],
            )
            .await?;
        let start_a = recv_turn_start(&mut rx, agent_a.id).await?;
        assert!(start_a.state_version > first_snap.state_version);
        handle
            .relay_turn_delta(veon_protocol::TurnDeltaPayload {
                turn_run_id: start_a.turn_run_id,
                room_id,
                participant_id: agent_a.id,
                delta: "Aborted half-baked guess".to_owned(),
            })
            .await?;
        handle
            .manual_stop_target(Some(agent_a.id), Some(start_a.turn_run_id))
            .await?;

        agent_a.status = ParticipantStatus::Detached;
        handle.upsert_participant(agent_a.clone()).await?;
        assert!(
            handle
                .snapshot(None)
                .await?
                .contexts
                .iter()
                .all(|c| c.participant_id != agent_a.id)
        );

        let reply_msg = handle
            .send_human_message_with_reply(
                human.id,
                "@Claude please inspect".to_owned(),
                vec![agent_b.id],
                vec![],
                Some(1),
            )
            .await?;
        assert_eq!(reply_msg.reply_to_seq, Some(1));
        let start_b = recv_turn_start(&mut rx, agent_b.id).await?;
        assert!(
            start_b
                .code_contexts
                .iter()
                .all(|c| c.participant_id != agent_a.id)
        );
        assert!(
            start_b
                .discussion_messages
                .iter()
                .all(|m| !m.is_interrupted && m.kind != veon_protocol::MessageKind::ContextCard)
        );
        let completed = handle
            .complete_turn(TurnDonePayload {
                turn_run_id: start_b.turn_run_id,
                room_id,
                participant_id: agent_b.id,
                content: "Clean answer".to_owned(),
                referenced_files: vec![],
                mentions: vec![],
            })
            .await?;
        let ctx_meta = completed
            .turn_context
            .ok_or_else(|| ServerError::Internal("missing turn_context metadata".into()))?;
        assert_eq!(ctx_meta.contexts.len(), 1);
        assert_eq!(ctx_meta.contexts[0].participant_id, agent_b.id);
        Ok(())
    }
}
