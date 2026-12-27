use veon_protocol::{
    DecisionAckStatus, DecisionRecord, ParticipantId, ParticipantKind, ParticipantStatus,
    ParticipantSummary, UserId, VerificationStatus,
};

/// An assignment describes work. Only an explicit invitation authorizes a personal handoff.
pub fn handoff_invitation(
    record: &DecisionRecord,
    participant: &ParticipantSummary,
) -> Option<DecisionAckStatus> {
    if participant.room_id != record.room_id
        || participant.kind != ParticipantKind::Agent
        || !matches!(
            participant.status,
            ParticipantStatus::Live | ParticipantStatus::Offline
        )
    {
        return None;
    }
    invitation(record, participant.id, Some(participant.owner_user_id))
}

pub(super) fn invitation(
    record: &DecisionRecord,
    target: ParticipantId,
    owner: Option<UserId>,
) -> Option<DecisionAckStatus> {
    // Passing verification retires invitations without removing the public contract.
    if !record.status.is_effective_baseline()
        || record.verification_status == VerificationStatus::Verified
    {
        return None;
    }
    let mut receipts = record.acks.iter().filter(|a| a.participant_id == target);
    let receipt = receipts.next()?;
    if receipts.next().is_some() || receipt.status == DecisionAckStatus::Rejected {
        return None;
    }
    let mut actions = record
        .agent_actions
        .iter()
        .filter(|a| a.participant_id == Some(target));
    let assigned = actions.next()?.owner_user_id?;
    if owner.is_some_and(|expected| expected != assigned)
        || actions.any(|a| a.owner_user_id != Some(assigned))
    {
        return None;
    }
    Some(receipt.status)
}
