mod command;
mod effects;
mod handle;
mod mentions;
mod registry;
mod restore;
mod runtime;

pub use command::RoomCommand;
pub use handle::RoomActorHandle;
pub use registry::{RoomInvite, RoomRegistry};

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, ContextPacket, ContextPacketId, DEFAULT_TURN_LIMIT,
        DecisionAckPayload, DecisionAckStatus, DeviceId, ParticipantId, ParticipantKind,
        ParticipantStatus, ParticipantSummary, RoomId, RoomMode, RoomState, SessionAttachMode,
        TurnAbortReason, TurnDonePayload, TurnStatusPayload, UserId, WsEvent,
    };

    use super::*;
    use crate::error::ServerError;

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
            assumptions: vec!["client sends cursor".to_owned()],
            files: vec!["api/feed.ts".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("main".to_owned()),
            approved_at: Utc::now(),
        }
    }

    #[tokio::test]
    async fn room_actor_runs_two_agent_alignment_and_pauses() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "API Pagination".to_owned(),
                RoomMode::Ephemeral,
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
                assert_eq!(start.peer_contexts.len(), 2);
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
                        .unread_messages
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
    async fn room_actor_syncs_decision_and_updates_acks() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let zhou = UserId::new();
        let handle = registry
            .create_room(
                "Decision Sync".to_owned(),
                RoomMode::Ephemeral,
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

        let decision = handle
            .create_decision(
                lin,
                "Keep total on page 1, use next_cursor afterwards.".to_owned(),
            )
            .await?;
        assert_eq!(decision.acks.len(), 2);
        assert!(
            decision
                .acks
                .iter()
                .all(|a| a.status == DecisionAckStatus::Pending)
        );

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
    async fn human_interrupt_immediately_aborts_speaking_agent() -> Result<(), ServerError> {
        let registry = RoomRegistry::new();
        let lin = UserId::new();
        let handle = registry
            .create_room(
                "Interrupt Test".to_owned(),
                RoomMode::Ephemeral,
                DEFAULT_TURN_LIMIT,
                lin,
            )
            .await?;
        let room_id = handle.room_id();
        let human = ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Human,
            display_name: "Lin".to_owned(),
            owner_user_id: lin,
            device_id: None,
            adapter_kind: None,
            capability_mode: None,
            attach_mode: None,
            local_session_ref: None,
            role_tag: None,
            status: ParticipantStatus::Live,
            has_approved_context: false,
        };
        let agent = make_agent(room_id, lin, DeviceId::new(), "Codex", AdapterKind::Codex);
        handle.upsert_participant(human.clone()).await?;
        handle.upsert_participant(agent.clone()).await?;

        let mut rx = handle.subscribe();
        handle.start_alignment().await?;
        handle
            .send_human_message(
                human.id,
                "Hold on, let's check prod logs first.".to_owned(),
                vec![],
            )
            .await?;

        let mut saw_abort = false;
        while let Ok(env) = rx.try_recv() {
            if let WsEvent::TurnAbort(abort) = env.event {
                assert_eq!(abort.reason, TurnAbortReason::HumanInterrupt);
                saw_abort = true;
            }
        }
        assert!(saw_abort);
        assert_eq!(
            handle.snapshot(None).await?.room.state,
            RoomState::AwaitingHuman
        );
        Ok(())
    }
}
