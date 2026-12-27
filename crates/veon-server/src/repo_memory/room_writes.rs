use std::collections::HashMap;

use crate::error::ServerError;
use crate::repo::DecisionConfirmation;
use veon_protocol::{
    Checkpoint, DecisionAck, DecisionId, DecisionRecord, DecisionStatus, ParticipantSummary,
    RoomInvite, RoomMessage, RoomSnapshotPayload, RoomSummary,
};

pub(super) fn issue_invite(
    invites: &mut HashMap<String, RoomInvite>,
    invite: &RoomInvite,
    reuse_active: bool,
) -> RoomInvite {
    if reuse_active
        && let Some(active) = invites.values().find(|stored| {
            stored.room_id == invite.room_id && stored.expires_at > chrono::Utc::now()
        })
    {
        return active.clone();
    }
    invites.retain(|_, existing| existing.room_id != invite.room_id);
    invites.insert(invite.invite_token.clone(), invite.clone());
    invite.clone()
}

pub(super) fn new_snapshot(room: &RoomSummary) -> RoomSnapshotPayload {
    RoomSnapshotPayload {
        room: room.clone(),
        participants: Vec::new(),
        contexts: Vec::new(),
        messages: Vec::new(),
        active_turn: None,
        active_turns: Vec::new(),
        queued_turns: Vec::new(),
        decisions: Vec::new(),
        checkpoints: Vec::new(),
        inherited_decisions: Vec::new(),
        upstream_evidences: Vec::new(),
    }
}

pub(super) fn participant(snap: &mut RoomSnapshotPayload, participant: &ParticipantSummary) {
    if let Some(existing) = snap
        .participants
        .iter_mut()
        .find(|p| p.id == participant.id)
    {
        *existing = participant.clone();
    } else {
        snap.participants.push(participant.clone());
    }
    snap.room
        .governance_policy
        .clear_detached_agent(participant);
}

pub(super) fn checkpoint(snap: &mut RoomSnapshotPayload, checkpoint: &Checkpoint) {
    if let Some(existing) = snap
        .checkpoints
        .iter_mut()
        .find(|item| item.id == checkpoint.id)
    {
        *existing = checkpoint.clone();
    } else {
        snap.checkpoints.push(checkpoint.clone());
    }
}

pub(super) fn message(snap: &mut RoomSnapshotPayload, message: &RoomMessage) {
    snap.room.updated_at = message.created_at;
    snap.messages.push(message.clone());
}

pub(super) fn decision(snap: &mut RoomSnapshotPayload, decision: &DecisionRecord) {
    if let Some(existing) = snap.decisions.iter_mut().find(|d| d.id == decision.id) {
        *existing = decision.clone();
    } else {
        snap.decisions.push(decision.clone());
    }
}

pub(super) fn confirm(
    snap: &mut RoomSnapshotPayload,
    change: DecisionConfirmation<'_>,
) -> Result<(), ServerError> {
    change.validate()?;
    let next = change.decision;
    if !snap.decisions.iter().any(|d| {
        d.id == next.id
            && d.status == DecisionStatus::Draft
            && d.draft_revision == next.draft_revision
    }) || snap.messages.last().map_or(0, |m| m.seq) != change.checkpoint.boundary_seq
    {
        return Err(DecisionConfirmation::conflict());
    }
    if let Some(id) = next.supersedes_decision_id {
        let previous = snap
            .decisions
            .iter_mut()
            .find(|d| d.id == id && d.status.is_effective_baseline())
            .ok_or_else(DecisionConfirmation::conflict)?;
        previous.status = DecisionStatus::Superseded;
    }
    checkpoint(snap, change.checkpoint);
    decision(snap, next);
    message(snap, change.message);
    Ok(())
}

pub(super) async fn assess_decision(
    repo: &super::InMemoryRoomRepository,
    change: crate::repo::Assessment<'_>,
) -> Result<(), ServerError> {
    let previous = change.previous;
    let mut rooms = repo.rooms.write().await;
    let current = rooms
        .get_mut(&previous.room_id)
        .and_then(|s| s.decisions.iter_mut().find(|d| d.id == previous.id))
        .filter(|d| d.status.is_effective_baseline() && d.evidence_refs == previous.evidence_refs)
        .ok_or_else(crate::repo::Assessment::conflict)?;
    let mut evidence = repo.evidences.write().await;
    evidence.extend(change.evidence.iter().map(|ev| (ev.id, ev.clone())));
    change.append_to(current);
    Ok(())
}

pub(super) fn ack(
    snap: &mut RoomSnapshotPayload,
    decision_id: DecisionId,
    ack: &DecisionAck,
) -> Result<(), ServerError> {
    let record = snap
        .decisions
        .iter_mut()
        .find(|d| d.id == decision_id)
        .ok_or_else(|| ServerError::NotFound(format!("decision {decision_id} not found")))?;
    if let Some(existing) = record
        .acks
        .iter_mut()
        .find(|a| a.participant_id == ack.participant_id)
    {
        *existing = ack.clone();
    } else {
        record.acks.push(ack.clone());
    }
    Ok(())
}
