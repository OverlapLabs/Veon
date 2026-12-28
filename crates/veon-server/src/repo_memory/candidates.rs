use std::collections::HashMap;
use veon_protocol::{
    ParticipantKind, ParticipantSummary, ProjectId, ProjectMemberCandidate, RoomId,
    RoomSnapshotPayload, UserId,
};

pub(super) fn project_member_candidates(
    rooms: &HashMap<RoomId, RoomSnapshotPayload>,
    project_id: ProjectId,
    owner: UserId,
) -> Vec<ProjectMemberCandidate> {
    let active = |p: &ParticipantSummary| {
        p.kind == ParticipantKind::Human && p.status != veon_protocol::ParticipantStatus::Detached
    };
    let mut candidates = HashMap::new();
    for room in rooms.values() {
        if room.room.project_id != Some(project_id)
            || !room
                .participants
                .iter()
                .any(|p| active(p) && p.owner_user_id == owner)
        {
            continue;
        }
        for p in room
            .participants
            .iter()
            .filter(|p| active(p) && p.owner_user_id != owner)
        {
            candidates
                .entry(p.owner_user_id)
                .or_insert_with(|| ProjectMemberCandidate {
                    user_id: p.owner_user_id,
                    display_name: p.display_name.clone(),
                });
        }
    }
    candidates.into_values().collect()
}
