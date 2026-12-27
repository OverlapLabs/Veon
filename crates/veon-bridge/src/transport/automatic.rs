//! Only a fresh invitation may start an automatic delivery. A reconnect can repair
//! files but must never replay a session turn from a snapshot.
use std::collections::{HashMap, HashSet};

use veon_protocol::{
    AdapterCapabilityMode, DecisionAckStatus, DecisionId, DecisionRecord, DecisionSyncPayload,
    HelloAckPayload, ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId,
    RoomState, VerificationStatus, WsEvent,
};

use super::{BridgeClient, BridgeConnectionStatus, LocalParticipantBinding, local_handoff};
use crate::adapter::{LocalHandoffStatus, SessionDelivery};
use crate::error::BridgeError;
use crate::writeback::{
    ContractIndex, decision_followup_prompt, handoff_invitation, handoff_payload,
    write_decision_file,
};

#[derive(Default)]
pub(super) struct LiveInvitations {
    agents: HashMap<ParticipantId, ParticipantSummary>,
    archived: HashSet<RoomId>,
    indexes: HashMap<RoomId, ContractIndex>,
    invitations: HashMap<(DecisionId, ParticipantId), Invitation>,
}

#[derive(PartialEq, Eq)]
enum Invitation {
    New,
    Sending,
    Closed,
}

impl LiveInvitations {
    pub(super) fn observe(&mut self, event: &WsEvent, status: &BridgeConnectionStatus) {
        let BridgeConnectionStatus::Connected { ack } = status else {
            return;
        };
        match event {
            WsEvent::RoomSnapshot(snapshot) => {
                let room_id = snapshot.room.id;
                self.reset_room(room_id);
                self.set_room_state(room_id, snapshot.room.state);
                self.indexes.insert(
                    room_id,
                    ContractIndex::from_records(
                        room_id,
                        snapshot
                            .decisions
                            .iter()
                            .filter(|d| d.room_id == room_id)
                            .chain(snapshot.inherited_decisions.iter()),
                    ),
                );
                for p in &snapshot.participants {
                    if p.room_id == room_id {
                        self.track(p, ack);
                    }
                }
                // This includes old pending receipts. Reconnect repairs their files only.
                for decision in &snapshot.decisions {
                    for receipt in &decision.acks {
                        self.close(decision.id, receipt.participant_id);
                    }
                }
            }
            WsEvent::RoomStateChanged(change) => self.set_room_state(change.room_id, change.state),
            WsEvent::ParticipantUpdated(p) => self.track(p, ack),
            WsEvent::HandoffCreated(invite) if self.agents.contains_key(&invite.participant_id) => {
                self.invitations
                    .entry((invite.decision_id, invite.participant_id))
                    .or_insert(Invitation::New);
            }
            WsEvent::HandoffStatusUpdated(receipt)
                if receipt.status != DecisionAckStatus::Pending =>
            {
                self.close(receipt.decision_id, receipt.participant_id);
            }
            WsEvent::DecisionSuperseded(old) | WsEvent::DecisionVerified(old) => {
                for ((id, _), state) in &mut self.invitations {
                    if *id == old.decision_id {
                        *state = Invitation::Closed;
                    }
                }
            }
            WsEvent::DecisionUpdated(record) => {
                for receipt in &record.acks {
                    if receipt.status != DecisionAckStatus::Pending
                        || !record.status.is_effective_baseline()
                        || record.verification_status == VerificationStatus::Verified
                    {
                        self.close(record.id, receipt.participant_id);
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) fn reset_room(&mut self, room: RoomId) {
        self.agents.retain(|_, p| p.room_id != room);
        self.invitations
            .retain(|(_, id), _| self.agents.contains_key(id));
        self.indexes.remove(&room);
        self.archived.remove(&room);
    }

    pub(super) fn confirmed_index(
        &mut self,
        record: &DecisionRecord,
    ) -> Option<(ContractIndex, Vec<ParticipantSummary>)> {
        let room = record.room_id;
        // Without a full snapshot we cannot safely replace an existing index.
        let index = self.indexes.get_mut(&room)?;
        if !index.observe(record) || self.archived.contains(&room) {
            return None;
        }
        let participants: Vec<_> = self
            .agents
            .values()
            .filter(|p| p.room_id == room)
            .cloned()
            .collect();
        (!participants.is_empty()).then(|| (index.clone(), participants))
    }

    fn set_room_state(&mut self, room: RoomId, state: RoomState) {
        if state == RoomState::Archived {
            self.archived.insert(room);
            for ((_, participant), invitation) in &mut self.invitations {
                if self
                    .agents
                    .get(participant)
                    .is_some_and(|p| p.room_id == room)
                {
                    *invitation = Invitation::Closed;
                }
            }
        } else {
            self.archived.remove(&room);
        }
    }

    fn close(&mut self, decision: DecisionId, participant: ParticipantId) {
        if self.agents.contains_key(&participant) {
            self.invitations
                .insert((decision, participant), Invitation::Closed);
        }
    }

    fn track(&mut self, p: &ParticipantSummary, ack: &HelloAckPayload) {
        if p.owner_user_id != ack.user_id
            || p.device_id != Some(ack.device_id)
            || p.kind != ParticipantKind::Agent
            || !matches!(
                p.status,
                ParticipantStatus::Live | ParticipantStatus::Offline
            )
        {
            self.remove(p.id);
            return;
        }
        if self.agents.get(&p.id).is_some_and(|old| {
            old.local_session_ref != p.local_session_ref
                || old.adapter_kind != p.adapter_kind
                || old.capability_mode != p.capability_mode
                || old.status != p.status
                || old.room_id != p.room_id
        }) {
            self.remove(p.id);
        }
        self.agents.insert(p.id, p.clone());
    }

    pub(super) fn remove(&mut self, id: ParticipantId) {
        self.agents.remove(&id);
        self.invitations.retain(|(_, target), _| *target != id);
    }

    pub(super) fn claim(&mut self, payload: &DecisionSyncPayload) -> Option<ParticipantSummary> {
        let key = (payload.decision_id, payload.participant_id);
        let invitation = self.invitations.get_mut(&key)?;
        if *invitation != Invitation::New {
            return None;
        }
        *invitation = Invitation::Sending;
        let agent = self.agents.get(&payload.participant_id)?;
        if self.archived.contains(&agent.room_id)
            || payload.room_id != agent.room_id
            || payload.adapter_kind != agent.adapter_kind
            || payload.local_session_ref != agent.local_session_ref
            || !payload.status.is_effective_baseline()
            || payload.version == 0
            || !payload.active_decisions.iter().any(|d| {
                d.id == payload.decision_id
                    && d.version == payload.version
                    && handoff_invitation(d, agent) == Some(DecisionAckStatus::Pending)
            })
        {
            return None;
        }
        Some(agent.clone())
    }
}

impl BridgeClient {
    pub(super) fn still_invited(&self, payload: &DecisionSyncPayload) -> bool {
        matches!(
            self.state.get_room_auto_writeback(payload.room_id),
            Ok(Some(true))
        ) && self.invitations.lock().is_ok_and(|state| {
            state
                .invitations
                .get(&(payload.decision_id, payload.participant_id))
                == Some(&Invitation::Sending)
        })
    }

    pub(super) async fn automatic_writeback(
        &self,
        binding: &LocalParticipantBinding,
        agent: &ParticipantSummary,
        payload: &DecisionSyncPayload,
    ) -> Result<SessionDelivery, BridgeError> {
        let record = payload
            .active_decisions
            .iter()
            .find(|d| {
                d.id == payload.decision_id
                    && d.version == payload.version
                    && handoff_invitation(d, agent) == Some(DecisionAckStatus::Pending)
            })
            .ok_or_else(|| BridgeError::Internal("inactive decision invitation".to_owned()))?;
        if !self.still_invited(payload) {
            return Err(BridgeError::Internal(
                "automatic writeback disabled".to_owned(),
            ));
        }
        // Reconstruct from the checked record and the observed local participant.
        // Never import a runtime ID or a different action list from the sync envelope.
        let mut local = handoff_payload(record, agent, None);
        local.active_decisions.clone_from(&payload.active_decisions);
        let path = write_decision_file(&binding.workspace_root, &local)?;
        let Some(original) = agent
            .local_session_ref
            .as_deref()
            .filter(|id| !id.trim().is_empty() && !id.starts_with('-'))
        else {
            return Ok(SessionDelivery::NoSession);
        };
        if agent.status != ParticipantStatus::Live
            || agent.capability_mode != Some(AdapterCapabilityMode::Active)
        {
            return Ok(SessionDelivery::Manual);
        }
        let text = decision_followup_prompt(&local, &path);
        let id = format!("decision:{}:v{}:{}", record.id, record.version, agent.id);
        let receipt = local_handoff::Receipt::new(&self.state, &id, agent, &text);
        let result = local_handoff::deliver(binding, original, &text, &receipt, || {
            self.still_invited(payload)
        })
        .await;
        Ok(match result {
            LocalHandoffStatus::Delivered => SessionDelivery::Original,
            LocalHandoffStatus::Busy => SessionDelivery::Busy,
            LocalHandoffStatus::Manual => SessionDelivery::Manual,
            LocalHandoffStatus::Unconfirmed => SessionDelivery::Unconfirmed,
        })
    }
}
