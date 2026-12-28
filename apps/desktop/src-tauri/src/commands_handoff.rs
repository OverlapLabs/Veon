use serde::Deserialize;
use tauri::State;
use veon_bridge::adapter::LocalHandoffStatus;
use veon_bridge::transport::{HandoffPreview, LocalReceipt};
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
    draft_revision: Option<u32>,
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
                    && self.draft_revision.is_none_or(|r| r == d.draft_revision)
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

/// Read only the on-device receipt. Opening a preview must not dispatch anything.
#[tauri::command]
pub async fn local_handoff_receipt(
    state: State<'_, DesktopState>,
    preview: HandoffPreview,
) -> Result<Option<LocalReceipt>, String> {
    state
        .active_client()
        .await?
        .local_handoff_receipt(&preview)
        .await
        .map_err(|_| "暂时无法读取本机回执".to_owned())
}

/// Only the room id is used by the network request. The preview and delivery stay local.
#[tauri::command]
pub async fn send_local_handoff(
    state: State<'_, DesktopState>,
    preview: HandoffPreview,
    request_id: String,
    replaces: Option<LocalReceipt>,
    decision_guard: Option<DecisionGuard>,
) -> Result<LocalHandoffStatus, String> {
    let room_id = preview.room_id;
    let Ok(client) = state.active_client().await else {
        return Ok(LocalHandoffStatus::Manual);
    };
    let Ok(snapshot) =
        get_json::<RoomSnapshotPayload>(&state, &format!("/api/v1/rooms/{room_id}?limit=0")).await
    else {
        return Ok(LocalHandoffStatus::Manual);
    };
    if let Some(guard) = decision_guard {
        guard.validate(&snapshot, room_id, preview.participant_id)?;
    } else if snapshot.room.id != room_id {
        return Ok(LocalHandoffStatus::Manual);
    }
    Ok(client
        .send_local_handoff(&snapshot, &preview, &request_id, replaces)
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
    fn private_delivery_checks_draft_terms_even_when_the_published_version_is_unchanged()
    -> serde_json::Result<()> {
        let (mut guard, mut snapshot, agent) = preview()?;
        guard.assigned = false;
        guard.status = DecisionStatus::Draft;
        snapshot.decisions[0].status = DecisionStatus::Draft;
        guard.draft_revision = Some(1);
        snapshot.decisions[0].draft_revision = 2;
        assert_eq!(
            guard.validate(&snapshot, snapshot.room.id, agent),
            Err(DECISION_CHANGED)
        );
        guard.draft_revision = Some(2);
        assert_eq!(guard.validate(&snapshot, snapshot.room.id, agent), Ok(()));
        Ok(())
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
