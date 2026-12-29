use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, EngineInput, MessageId, MessageKind, OrchestratorError,
    ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, ReviewedReplyRequest,
    RoomMessage, RoomState, UserId,
};

use super::command::{AppendMessageInput, RoomCommand};
use super::handle::RoomActorHandle;
use super::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActorHandle {
    pub(crate) async fn post_reviewed(
        &self,
        owner: UserId,
        id: MessageId,
        request: ReviewedReplyRequest,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::ReviewedReply {
            owner,
            id,
            request: Box::new(request),
            reply,
        })
        .await
    }
}

impl RoomActor {
    pub(super) async fn on_reviewed_reply(
        &mut self,
        owner: UserId,
        id: MessageId,
        request: ReviewedReplyRequest,
    ) -> Result<RoomMessage, ServerError> {
        let human = self
            .participants
            .iter()
            .find(|p| {
                p.kind == ParticipantKind::Human
                    && p.owner_user_id == owner
                    && p.status != ParticipantStatus::Detached
            })
            .ok_or_else(|| ServerError::Forbidden("请先加入群聊".into()))?
            .clone();
        let content = request.content.trim();
        if let Some(previous) = self.messages.iter().find(|m| m.id == id) {
            let same = self.participants.iter().any(|p| {
                Some(p.id) == previous.sender_participant_id
                    && p.owner_user_id == owner
                    && p.adapter_kind == request.adapter_kind
            });
            if same && previous.content == content && previous.reply_to_seq == request.reply_to_seq
            {
                return Ok(previous.clone());
            }
            return Err(ServerError::Conflict(
                "本次回复已送达，请在群聊中继续".into(),
            ));
        }
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        if request.reply_to_seq.is_some_and(|seq| {
            !self.messages.iter().any(|m| {
                m.seq == seq
                    && !m.is_interrupted
                    && matches!(m.kind, MessageKind::OpeningCard | MessageKind::Chat)
            })
        }) {
            return Err(ServerError::Conflict("引用的消息已不可用".into()));
        }
        // Check the agent roster in the actor, not just at the HTTP boundary. Joining humans
        // and pending invites are serialized by the registry membership lock.
        if self.participants.iter().any(|p| {
            p.kind == ParticipantKind::Agent
                && p.status != ParticipantStatus::Detached
                && !request
                    .audience
                    .agents
                    .iter()
                    .any(|a| a.participant_id == p.id)
        }) {
            return Err(ServerError::Conflict("群聊成员已变更，请重新核对".into()));
        }
        let sender = if let Some(kind) = request.adapter_kind {
            self.reviewed_author(&human, kind).await?
        } else {
            human.id
        };
        // The approval covers one message only. Mentions in a draft cannot start a relay.
        let mut message = self.prepare_message(AppendMessageInput {
            sender_participant_id: Some(sender),
            kind: MessageKind::Chat,
            content: content.into(),
            attachments: vec![],
            referenced_files: vec![],
            mentions: vec![],
            turn_run_id: None,
            reply_to_seq: request.reply_to_seq,
            turn_input_seq: None,
            decision_id: None,
            turn_context: None,
        });
        message.id = id;
        let message = self.persist_and_emit_message(message).await?;
        self.dispatch_engine_input(EngineInput::HumanMessage { mentions: vec![] })
            .await?;
        Ok(message)
    }

    // A detached, passive author preserves attribution in the log without opening a
    // remote invocation channel, binding a session or exposing a private session name.
    async fn reviewed_author(
        &mut self,
        human: &ParticipantSummary,
        kind: AdapterKind,
    ) -> Result<ParticipantId, ServerError> {
        let tag = "单次查证";
        if let Some(p) = self.participants.iter().find(|p| {
            p.kind == ParticipantKind::Agent
                && p.owner_user_id == human.owner_user_id
                && p.adapter_kind == Some(kind)
                && p.role_tag.as_deref() == Some(tag)
                && p.status == ParticipantStatus::Detached
                && p.device_id.is_none()
                && p.local_session_ref.is_none()
                && p.capability_mode == Some(AdapterCapabilityMode::Passive)
        }) {
            return Ok(p.id);
        }
        let label = match kind {
            AdapterKind::ClaudeCode => "Claude Code",
            AdapterKind::Codex => "Codex",
            AdapterKind::Cursor => "Cursor",
            AdapterKind::Antigravity => "Antigravity",
            AdapterKind::OpenCode => "OpenCode",
            AdapterKind::Custom => "Agent",
        };
        let author = ParticipantSummary {
            id: ParticipantId::new(),
            room_id: self.summary.id,
            display_name: format!("{}的 {label}", human.display_name),
            owner_user_id: human.owner_user_id,
            kind: ParticipantKind::Agent,
            adapter_kind: Some(kind),
            device_id: None,
            local_session_ref: None,
            attach_mode: None,
            capability_mode: Some(AdapterCapabilityMode::Passive),
            role_tag: Some(tag.to_owned()),
            status: ParticipantStatus::Detached,
            model: None,
            reasoning_effort: None,
            has_approved_context: false,
        };
        Ok(self.on_upsert_participant(author).await?.id)
    }
}
