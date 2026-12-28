use std::collections::HashMap;

use crate::error::ServerError;
use crate::repo::{DecisionConfirmation, DiscussionCreation, DraftWrite, TaskRoomCreation};
use veon_protocol::{
    Checkpoint, DecisionAck, DecisionId, DecisionRecord, DecisionStatus, ParticipantKind,
    ParticipantStatus, ParticipantSummary, ProjectId, ProjectSnapshot, RoomId, RoomInvite,
    RoomMessage, RoomSnapshotPayload, RoomSummary,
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
        reply_inbox: None,
        has_more_messages: false,
        earliest_seq: None,
        latest_seq: None,
        active_turn: None,
        active_turns: Vec::new(),
        queued_turns: Vec::new(),
        decisions: Vec::new(),
        checkpoints: Vec::new(),
        inherited_decisions: Vec::new(),
        upstream_evidences: Vec::new(),
        state_version: None,
    }
}

pub(super) fn discussion(
    rooms: &mut HashMap<RoomId, RoomSnapshotPayload>,
    creations: &mut super::Creations,
    change: DiscussionCreation<'_>,
) -> RoomId {
    if let Some(id) = change.creation_id {
        let key = (change.room.created_by, id);
        if let Some(existing) = creations.get(&key) {
            return *existing;
        }
        creations.insert(key, change.room.id);
    }
    let mut snapshot = new_snapshot(change.room);
    snapshot.participants.push(change.creator.clone());
    rooms.insert(change.room.id, snapshot);
    change.room.id
}

pub(super) fn task_room(
    rooms: &mut HashMap<RoomId, RoomSnapshotPayload>,
    projects: &mut HashMap<ProjectId, ProjectSnapshot>,
    change: TaskRoomCreation<'_>,
) -> Result<RoomId, ServerError> {
    let (project_id, item_id) = change.binding()?;
    let project = projects
        .get_mut(&project_id)
        .filter(|p| p.project.updated_at == change.project_updated_at)
        .ok_or_else(ServerError::stale_project)?;
    let item = project
        .work_items
        .iter_mut()
        .find(|w| w.id == item_id && w.task_room_id.is_none())
        .ok_or_else(ServerError::stale_project)?;
    let candidates: Vec<_> = rooms
        .values()
        .filter(|s| s.room.project_id == Some(project_id) && s.room.work_item_id == Some(item_id))
        .take(2)
        .map(|s| {
            let member = s.participants.iter().any(|p| {
                p.kind == ParticipantKind::Human
                    && p.owner_user_id == change.room.created_by
                    && p.status != ParticipantStatus::Detached
            });
            (s.room.id, member)
        })
        .collect();
    let room_id = TaskRoomCreation::recover(&candidates)?.unwrap_or_else(|| {
        let mut snapshot = new_snapshot(change.room);
        participant(&mut snapshot, change.creator);
        rooms.insert(change.room.id, snapshot);
        change.room.id
    });
    item.task_room_id = Some(room_id);
    project.project.updated_at = change.updated_at();
    Ok(room_id)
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

pub(super) fn save_draft(
    rooms: &mut HashMap<RoomId, RoomSnapshotPayload>,
    change: DraftWrite<'_>,
) -> Result<(), ServerError> {
    let next = change.draft;
    if change.previous.is_none()
        && rooms
            .values()
            .any(|room| room.decisions.iter().any(|d| d.id == next.id))
    {
        return Err(DraftWrite::conflict());
    }
    let room = rooms
        .get_mut(&next.room_id)
        .ok_or_else(DraftWrite::conflict)?;
    let stored = room.decisions.iter().find(|d| d.id == next.id);
    if stored != change.previous
        || stored.is_some_and(|d| {
            d.status != DecisionStatus::Draft || d.author_user_id != next.author_user_id
        })
    {
        return Err(DraftWrite::conflict());
    }
    decision(room, next);
    Ok(())
}

fn decision(snap: &mut RoomSnapshotPayload, decision: &DecisionRecord) {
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
            && d.approved_by_user_ids
                .iter()
                .all(|id| next.approved_by_user_ids.contains(id))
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
