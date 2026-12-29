use veon_protocol::{
    AdapterCapabilityMode, EngineInput, MessageAttachment, MessageId, MessageKind,
    OrchestratorError, ParticipantId, ParticipantKind, ParticipantStatus, RoomMessage, RoomState,
    validate_message_attachments,
};

use super::command::{AppendMessageInput, RoomCommand};
use super::handle::RoomActorHandle;
use super::mentions::merge_mentions;
use super::runtime::RoomActor;
use crate::error::ServerError;

impl RoomActorHandle {
    pub async fn message_attachment(
        &self,
        message_id: MessageId,
        index: usize,
    ) -> Result<Option<MessageAttachment>, ServerError> {
        self.call(|reply| RoomCommand::MessageAttachment {
            message_id,
            index,
            reply,
        })
        .await
    }

    pub async fn send_human_message(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
    ) -> Result<RoomMessage, ServerError> {
        self.send_human_message_with_reply(
            sender_participant_id,
            content,
            mentions,
            attachments,
            None,
        )
        .await
    }

    pub async fn send_human_message_with_reply(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
        reply_to_seq: Option<i64>,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::SendHumanMessage {
            sender_participant_id,
            content,
            mentions,
            attachments,
            reply_to_seq,
            reply,
        })
        .await
    }

    pub async fn post_opening_card(
        &self,
        sender_participant_id: ParticipantId,
        content: String,
    ) -> Result<RoomMessage, ServerError> {
        self.call(|reply| RoomCommand::PostOpeningCard {
            sender_participant_id,
            content,
            reply,
        })
        .await
    }

    pub async fn trigger_opening_reply(
        &self,
        target_participant_id: ParticipantId,
    ) -> Result<(), ServerError> {
        self.call(|reply| RoomCommand::TriggerOpeningReply {
            target_participant_id,
            reply,
        })
        .await
    }
}

impl RoomActor {
    pub(super) async fn on_send_human_message(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
        mentions: Vec<ParticipantId>,
        attachments: Vec<MessageAttachment>,
        reply_to_seq: Option<i64>,
    ) -> Result<RoomMessage, ServerError> {
        if content.trim().is_empty() && attachments.is_empty() {
            return Err(ServerError::InvalidPayload(
                "message content and attachments cannot both be empty".to_owned(),
            ));
        }
        validate_message_attachments(&attachments).map_err(ServerError::InvalidPayload)?;
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        let valid_reply_to = reply_to_seq.filter(|seq| self.messages.iter().any(|m| m.seq == *seq));
        let resolved_mentions = merge_mentions(&content, mentions, &self.participants);
        let message = self
            .append_message(AppendMessageInput {
                sender_participant_id: Some(sender_participant_id),
                kind: MessageKind::Chat,
                content,
                attachments,
                referenced_files: Vec::new(),
                mentions: resolved_mentions.clone(),
                turn_run_id: None,
                reply_to_seq: valid_reply_to,
                turn_input_seq: None,
                decision_id: None,
                turn_context: None,
            })
            .await?;
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        if !resolved_mentions.is_empty() {
            self.last_trigger_seq = Some(message.seq);
            for &mentioned_id in &resolved_mentions {
                self.queued_trigger_seqs.insert(mentioned_id, message.seq);
            }
        }
        self.dispatch_engine_input_from(
            EngineInput::HumanMessage {
                mentions: resolved_mentions,
            },
            &prev_queue,
            &prev_active,
        )
        .await?;
        Ok(message)
    }

    pub(super) async fn on_post_opening_card(
        &mut self,
        sender_participant_id: ParticipantId,
        content: String,
    ) -> Result<RoomMessage, ServerError> {
        if content.trim().is_empty() {
            return Err(ServerError::InvalidPayload(
                "opening card content cannot be empty".to_owned(),
            ));
        }
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        self.append_message(AppendMessageInput {
            sender_participant_id: Some(sender_participant_id),
            kind: MessageKind::OpeningCard,
            content,
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            turn_context: None,
        })
        .await
    }

    pub(super) async fn on_trigger_opening_reply(
        &mut self,
        target_participant_id: ParticipantId,
    ) -> Result<(), ServerError> {
        if self.engine.state() == RoomState::Archived {
            return Err(OrchestratorError::RoomArchived.into());
        }
        if !self.participants.iter().any(|p| {
            p.id == target_participant_id
                && p.kind == ParticipantKind::Agent
                && p.status == ParticipantStatus::Live
                && p.device_id.is_some()
                && p.capability_mode == Some(AdapterCapabilityMode::Active)
        }) {
            return Err(OrchestratorError::NoEligibleAgent.into());
        }
        let seq = self
            .messages
            .iter()
            .find(|m| m.kind == MessageKind::OpeningCard)
            .map(|m| m.seq)
            .ok_or_else(|| ServerError::Conflict("此群没有开场问题，请引用具体消息".into()))?;
        let prev_queue = self.queued_turn_snapshots();
        let prev_active = self.sorted_active_turn_ids();
        self.last_trigger_seq = Some(seq);
        self.queued_trigger_seqs.insert(target_participant_id, seq);
        self.dispatch_engine_input_from(
            EngineInput::HumanMessage {
                mentions: vec![target_participant_id],
            },
            &prev_queue,
            &prev_active,
        )
        .await
    }
}
