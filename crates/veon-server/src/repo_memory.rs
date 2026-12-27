use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::RwLock;
use veon_protocol::{
    Checkpoint, ContextPacket, DecisionAck, DecisionId, DecisionRecord, EvidenceId, EvidenceRecord,
    ParticipantKind, ParticipantSummary, Project, ProjectId, ProjectMemberCandidate,
    ProjectSnapshot, RoadmapPatchId, RoomId, RoomMessage, RoomSnapshotPayload, RoomSummary,
    TurnRun, UserId,
};

use crate::actor::RoomInvite;
use crate::auth::AuthenticatedUser;
use crate::config::AuthMode;
use crate::error::ServerError;
use crate::repo::{DeviceRecord, RoadmapPatchBackup, RoomRepository};

#[derive(Clone, Default)]
pub struct InMemoryRoomRepository {
    rooms: Arc<RwLock<HashMap<RoomId, RoomSnapshotPayload>>>,
    invites: Arc<RwLock<HashMap<String, RoomInvite>>>,
    projects: Arc<RwLock<HashMap<ProjectId, ProjectSnapshot>>>,
    evidences: Arc<RwLock<HashMap<EvidenceId, EvidenceRecord>>>,
    patch_backups: Arc<RwLock<HashMap<RoadmapPatchId, RoadmapPatchBackup>>>,
}

impl InMemoryRoomRepository {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl RoomRepository for InMemoryRoomRepository {
    async fn upsert_user(&self, _: &AuthenticatedUser, _: AuthMode) -> Result<(), ServerError> {
        Ok(())
    }

    async fn upsert_device(&self, _: &DeviceRecord) -> Result<(), ServerError> {
        Ok(())
    }

    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        guard
            .entry(room.id)
            .and_modify(|snap| snap.room = room.clone())
            .or_insert_with(|| RoomSnapshotPayload {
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
            });
        Ok(())
    }

    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError> {
        Ok(self.rooms.read().await.get(&room_id).cloned())
    }

    async fn list_rooms_for_user(&self, user_id: UserId) -> Result<Vec<RoomSummary>, ServerError> {
        let mut rooms: Vec<RoomSummary> = self
            .rooms
            .read()
            .await
            .values()
            .filter(|snap| {
                snap.participants
                    .iter()
                    .any(|p| p.kind == ParticipantKind::Human && p.owner_user_id == user_id)
            })
            .map(|snap| snap.room.clone())
            .collect();
        rooms.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(rooms)
    }

    async fn save_invite(&self, invite: &RoomInvite) -> Result<(), ServerError> {
        let mut guard = self.invites.write().await;
        guard.retain(|_, existing| existing.room_id != invite.room_id);
        guard.insert(invite.invite_token.clone(), invite.clone());
        Ok(())
    }

    async fn find_invite(&self, invite_token: &str) -> Result<Option<RoomInvite>, ServerError> {
        Ok(self.invites.read().await.get(invite_token).cloned())
    }

    async fn upsert_participant(
        &self,
        participant: &ParticipantSummary,
    ) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard.get_mut(&participant.room_id).ok_or_else(|| {
            ServerError::NotFound(format!("room {} not found", participant.room_id))
        })?;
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
        Ok(())
    }

    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&packet.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", packet.room_id)))?;
        snap.contexts
            .retain(|c| c.participant_id != packet.participant_id);
        snap.contexts.push(packet.clone());
        Ok(())
    }

    async fn save_checkpoint(&self, checkpoint: &Checkpoint) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard.get_mut(&checkpoint.room_id).ok_or_else(|| {
            ServerError::NotFound(format!("room {} not found", checkpoint.room_id))
        })?;
        if let Some(existing) = snap
            .checkpoints
            .iter_mut()
            .find(|item| item.id == checkpoint.id)
        {
            *existing = checkpoint.clone();
        } else {
            snap.checkpoints.push(checkpoint.clone());
        }
        Ok(())
    }

    async fn save_turn_run(&self, _: &TurnRun) -> Result<(), ServerError> {
        Ok(())
    }

    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&message.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", message.room_id)))?;
        snap.room.updated_at = message.created_at;
        snap.messages.push(message.clone());
        Ok(())
    }

    async fn save_decision(&self, decision: &DecisionRecord) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&decision.room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {} not found", decision.room_id)))?;
        if let Some(existing) = snap.decisions.iter_mut().find(|d| d.id == decision.id) {
            *existing = decision.clone();
        } else {
            snap.decisions.push(decision.clone());
        }
        Ok(())
    }

    async fn save_evidence(&self, evidence: &EvidenceRecord) -> Result<(), ServerError> {
        self.evidences
            .write()
            .await
            .insert(evidence.id, evidence.clone());
        Ok(())
    }

    async fn update_decision_ack(
        &self,
        room_id: RoomId,
        decision_id: DecisionId,
        ack: &DecisionAck,
    ) -> Result<(), ServerError> {
        let mut guard = self.rooms.write().await;
        let snap = guard
            .get_mut(&room_id)
            .ok_or_else(|| ServerError::NotFound(format!("room {room_id} not found")))?;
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

    async fn list_decisions_for_project(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<DecisionRecord>, ServerError> {
        let mut decisions: Vec<_> = self
            .rooms
            .read()
            .await
            .values()
            .filter(|snap| snap.room.project_id == Some(project_id))
            .flat_map(|snap| snap.decisions.iter().cloned())
            .collect();
        decisions.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(decisions)
    }

    async fn load_decisions_by_ids(
        &self,
        decision_ids: &[DecisionId],
    ) -> Result<Vec<DecisionRecord>, ServerError> {
        if decision_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut found: Vec<_> = self
            .rooms
            .read()
            .await
            .values()
            .flat_map(|snap| snap.decisions.iter())
            .filter(|decision| decision_ids.contains(&decision.id))
            .cloned()
            .collect();
        found.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(found)
    }

    async fn project_member_candidates(
        &self,
        project_id: ProjectId,
        owner: UserId,
    ) -> Result<Vec<ProjectMemberCandidate>, ServerError> {
        let active = |p: &ParticipantSummary| {
            p.kind == ParticipantKind::Human
                && p.status != veon_protocol::ParticipantStatus::Detached
        };
        let mut candidates = HashMap::new();
        for room in self.rooms.read().await.values() {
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
        Ok(candidates.into_values().collect())
    }

    async fn list_projects_for_user(&self, user_id: UserId) -> Result<Vec<Project>, ServerError> {
        let mut projects: Vec<_> = self
            .projects
            .read()
            .await
            .values()
            .map(|snapshot| &snapshot.project)
            .filter(|p| p.created_by == user_id || p.members.iter().any(|m| m.user_id == user_id))
            .cloned()
            .collect();
        projects.sort_by_key(|project| std::cmp::Reverse(project.updated_at));
        Ok(projects)
    }

    async fn save_project_snapshot(
        &self,
        snapshot: &ProjectSnapshot,
        expected_updated_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<(), ServerError> {
        let mut stored = snapshot.clone();
        stored.member_candidates.clear();
        let id = stored.project.id;
        let mut projects = self.projects.write().await;
        if projects.get(&id).map(|s| s.project.updated_at) != expected_updated_at {
            return Err(ServerError::stale_project());
        }
        projects.insert(id, stored);
        Ok(())
    }

    async fn load_project_snapshot(
        &self,
        project_id: ProjectId,
    ) -> Result<Option<ProjectSnapshot>, ServerError> {
        let mut snapshot = self.projects.read().await.get(&project_id).cloned();
        if let Some(snap) = snapshot.as_mut() {
            snap.decisions = self.list_decisions_for_project(project_id).await?;
        }
        Ok(snapshot)
    }

    async fn save_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
        backup: &RoadmapPatchBackup,
    ) -> Result<(), ServerError> {
        self.patch_backups
            .write()
            .await
            .insert(patch_id, backup.clone());
        Ok(())
    }

    async fn load_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
    ) -> Result<Option<RoadmapPatchBackup>, ServerError> {
        Ok(self.patch_backups.read().await.get(&patch_id).cloned())
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{
        DEFAULT_TURN_LIMIT, MessageId, MessageKind, RoomGovernancePolicy, RoomMode, RoomState,
        UserId,
    };

    use super::*;

    #[tokio::test]
    async fn stale_project_write_cannot_restore_a_revoked_member() -> Result<(), ServerError> {
        use veon_protocol::{ProjectMember, ProjectRole, ProjectStatus};

        let repo = InMemoryRoomRepository::new();
        let now = Utc::now();
        let id = ProjectId::new();
        let member_id = UserId::new();
        let mut stale = ProjectSnapshot {
            project: Project {
                id,
                name: "Original".to_owned(),
                repository: None,
                goal: None,
                status: ProjectStatus::Active,
                start_date: None,
                due_date: None,
                members: vec![ProjectMember {
                    user_id: member_id,
                    display_name: "Member".to_owned(),
                    role: ProjectRole::Member,
                }],
                created_by: UserId::new(),
                created_at: now,
                updated_at: now,
            },
            member_candidates: vec![],
            milestones: vec![],
            work_items: vec![],
            patches: vec![],
            decisions: vec![],
        };
        repo.save_project_snapshot(&stale, None).await?;
        let mut revoked = stale.clone();
        revoked.project.members.clear();
        revoked.project.updated_at += chrono::Duration::microseconds(1);
        repo.save_project_snapshot(&revoked, Some(now)).await?;

        stale.project.name = "Conflicting edit".to_owned();
        stale.project.updated_at += chrono::Duration::seconds(1);
        for expected in [Some(now), None] {
            assert!(matches!(
                repo.save_project_snapshot(&stale, expected).await,
                Err(ServerError::Conflict(_))
            ));
        }
        assert_eq!(repo.load_project_snapshot(id).await?, Some(revoked));
        assert_eq!(repo.list_projects_for_user(member_id).await?.len(), 0);
        Ok(())
    }

    #[tokio::test]
    async fn in_memory_repository_roundtrips_room_and_messages() -> Result<(), ServerError> {
        let repo = InMemoryRoomRepository::new();
        let now = Utc::now();
        let room = RoomSummary {
            id: RoomId::new(),
            title: "Repo Test".to_owned(),
            mode: RoomMode::Standalone,
            state: RoomState::Idle,
            default_turn_limit: DEFAULT_TURN_LIMIT,
            created_by: UserId::new(),
            dri_user_id: None,
            governance_policy: RoomGovernancePolicy::default(),
            project_id: None,
            work_item_id: None,
            created_at: now,
            updated_at: now,
        };
        repo.save_room(&room).await?;
        repo.append_message(&RoomMessage {
            id: MessageId::new(),
            room_id: room.id,
            seq: 1,
            sender_participant_id: None,
            kind: MessageKind::System,
            content: "Room created".to_owned(),
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            created_at: now,
        })
        .await?;

        let loaded = repo
            .load_room(room.id)
            .await?
            .ok_or_else(|| ServerError::NotFound("room missing".to_owned()))?;
        assert_eq!(loaded.room.title, "Repo Test");
        assert_eq!(loaded.messages.len(), 1);
        Ok(())
    }
}
