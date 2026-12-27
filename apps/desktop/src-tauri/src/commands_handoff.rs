use serde::Deserialize;
use tauri::State;
use veon_bridge::adapter::LocalHandoffStatus;
use veon_protocol::{
    DecisionId, DecisionStatus, ParticipantId, ParticipantKind, ParticipantStatus, RoomId,
    RoomSnapshotPayload,
};

use crate::http_proxy::get_json;
use crate::state::DesktopState;

const DECISION_CHANGED: &str = "veon:decision-changed";

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct DecisionGuard {
    id: DecisionId,
    version: u32,
    status: DecisionStatus,
    assigned: bool,
}

impl DecisionGuard {
    fn validate(
        &self,
        snapshot: &RoomSnapshotPayload,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Result<(), &'static str> {
        if snapshot.room.id != room_id {
            return Err(DECISION_CHANGED);
        }
        let decision = snapshot
            .decisions
            .iter()
            .find(|d| {
                d.room_id == room_id
                    && d.id == self.id
                    && d.version == self.version
                    && d.status == self.status
            })
            .ok_or(DECISION_CHANGED)?;
        if !self.assigned {
            return Ok(());
        }
        // Personal review of assigned work does not require a team handoff receipt.
        let agent = snapshot
            .participants
            .iter()
            .find(|p| {
                p.room_id == room_id
                    && p.id == participant_id
                    && p.kind == ParticipantKind::Agent
                    && matches!(
                        p.status,
                        ParticipantStatus::Live | ParticipantStatus::Offline
                    )
            })
            .ok_or(DECISION_CHANGED)?;
        let mut rows = decision
            .agent_actions
            .iter()
            .filter(|a| a.participant_id == Some(agent.id))
            .peekable();
        if !decision.status.is_effective_baseline()
            || rows.peek().is_none()
            || rows.any(|a| a.owner_user_id != Some(agent.owner_user_id))
        {
            return Err(DECISION_CHANGED);
        }
        Ok(())
    }
}

/// Only the room id is used by the network request. The preview and delivery stay local.
#[tauri::command]
pub async fn send_local_handoff(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
    expected_session_id: String,
    request_id: String,
    text: String,
    decision_guard: Option<DecisionGuard>,
) -> Result<LocalHandoffStatus, String> {
    let Ok(client) = state.active_client().await else {
        return Ok(LocalHandoffStatus::Manual);
    };
    let Ok(snapshot) =
        get_json::<RoomSnapshotPayload>(&state, &format!("/api/v1/rooms/{room_id}")).await
    else {
        return Ok(LocalHandoffStatus::Manual);
    };
    if let Some(guard) = decision_guard {
        guard.validate(&snapshot, room_id, participant_id)?;
    } else if snapshot.room.id != room_id {
        return Ok(LocalHandoffStatus::Manual);
    }
    Ok(client
        .send_local_handoff(
            &snapshot,
            participant_id,
            &expected_session_id,
            &request_id,
            &text,
        )
        .await)
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use veon_protocol::UserId;

    use super::*;

    fn preview() -> serde_json::Result<(DecisionGuard, RoomSnapshotPayload, ParticipantId)> {
        let (room, owner, agent, decision) = (
            RoomId::new(),
            UserId::new(),
            ParticipantId::new(),
            DecisionId::new(),
        );
        let time = "2026-12-27T10:00:00Z";
        let guard = serde_json::from_value(json!({
            "id": decision, "version": 2, "status": "confirmed", "assigned": true
        }))?;
        let snapshot = serde_json::from_value(json!({
            "room": {"id":room,"title":"Test","mode":"standalone","state":"idle","default_turn_limit":1,
                "created_by":owner,"created_at":time,"updated_at":time},
            "participants":[{"id":agent,"room_id":room,"kind":"agent","owner_user_id":owner,
                "display_name":"Test","status":"live","has_approved_context":false}],
            "contexts":[], "messages":[],
            "decisions":[{"id":decision,"room_id":room,"version":2,"status":"confirmed","author_user_id":owner,
                "content":"Terms","created_at":time,"acks":[],
                "agent_actions":[{"participant_id":agent,"owner_user_id":owner,"title":"Check","expected_output":"Plan"}]}]
        }))?;
        Ok((guard, snapshot, agent))
    }

    #[test]
    fn assigned_review_requires_consistent_ownership_but_no_invitation() -> serde_json::Result<()> {
        let (guard, mut snapshot, agent) = preview()?;
        let room = snapshot.room.id;
        assert_eq!(guard.validate(&snapshot, room, agent), Ok(()));
        assert_eq!(
            guard.validate(&snapshot, room, ParticipantId::new()),
            Err(DECISION_CHANGED)
        );
        let rows = &mut snapshot.decisions[0].agent_actions;
        let mut conflicting = rows[0].clone();
        conflicting.owner_user_id = Some(UserId::new());
        rows.push(conflicting);
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        snapshot.decisions[0].agent_actions.clear();
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        Ok(())
    }

    #[test]
    fn review_checks_the_previewed_room_id_version_and_status() -> serde_json::Result<()> {
        let (mut guard, mut snapshot, agent) = preview()?;
        let room = snapshot.room.id;
        assert_eq!(
            guard.validate(&snapshot, RoomId::new(), agent),
            Err(DECISION_CHANGED)
        );
        snapshot.decisions[0].status = DecisionStatus::Superseded;
        guard.assigned = false;
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        guard.status = DecisionStatus::Superseded;
        assert_eq!(guard.validate(&snapshot, room, agent), Ok(()));
        guard.assigned = true;
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        guard.assigned = false;
        snapshot.decisions[0].version += 1;
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        snapshot.decisions[0].version = guard.version;
        snapshot.decisions[0].room_id = RoomId::new();
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        snapshot.decisions[0].room_id = room;
        snapshot.decisions[0].id = DecisionId::new();
        assert_eq!(
            guard.validate(&snapshot, room, agent),
            Err(DECISION_CHANGED)
        );
        Ok(())
    }
}
