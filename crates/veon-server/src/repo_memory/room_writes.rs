use crate::error::ServerError;
use veon_protocol::{
    Checkpoint, DecisionAck, DecisionId, DecisionRecord, RoomMessage, RoomSnapshotPayload,
};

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
