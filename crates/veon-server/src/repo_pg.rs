use async_trait::async_trait;
use chrono::{DateTime, Utc};
use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    Checkpoint, ContextPacket, DecisionAck, DecisionId, DecisionRecord, EvidenceRecord,
    ParticipantSummary, Project, ProjectId, ProjectMemberCandidate, ProjectSnapshot,
    RoadmapPatchId, RoomGovernancePolicy, RoomId, RoomMessage, RoomSnapshotPayload, RoomState,
    RoomSummary, TurnRun, UserId, WorkItemId,
};

use crate::actor::RoomInvite;
use crate::auth::AuthenticatedUser;
use crate::config::AuthMode;
use crate::error::ServerError;
use crate::repo::{
    Assessment, DecisionConfirmation, DeviceRecord, RoadmapPatchBackup, RoomRepository,
};
use crate::repo_pg_codec::{
    auth_mode_str, capability_str, parse_room_mode, parse_room_state, room_mode_str, room_state_str,
};
use crate::repo_pg_read::{
    list_rooms_for_user, load_checkpoints, load_contexts, load_messages, load_participants,
};
use crate::{repo_pg_decisions, repo_pg_projects, repo_pg_write};

#[derive(Clone)]
pub struct PgRoomRepository {
    pool: PgPool,
}

impl PgRoomRepository {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl RoomRepository for PgRoomRepository {
    async fn upsert_user(
        &self,
        user: &AuthenticatedUser,
        auth_mode: AuthMode,
    ) -> Result<(), ServerError> {
        sqlx::query(
            "INSERT INTO users (id, handle, display_name, auth_provider, provider_subject, updated_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (id) DO UPDATE SET
                 display_name = EXCLUDED.display_name,
                 updated_at = NOW()",
        )
        .bind(user.user_id.as_uuid())
        .bind(&user.handle)
        .bind(&user.display_name)
        .bind(auth_mode_str(auth_mode))
        .bind(&user.handle)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn upsert_device(&self, device: &DeviceRecord) -> Result<(), ServerError> {
        let caps: Vec<&str> = device
            .capabilities
            .iter()
            .copied()
            .map(capability_str)
            .collect();
        sqlx::query(
            "INSERT INTO devices (id, user_id, hostname, os, capabilities, last_seen_at)
             VALUES ($1, $2, $3, $4, $5, NOW())
             ON CONFLICT (id) DO UPDATE SET
                 user_id = EXCLUDED.user_id,
                 hostname = EXCLUDED.hostname,
                 os = EXCLUDED.os,
                 capabilities = EXCLUDED.capabilities,
                 last_seen_at = NOW()",
        )
        .bind(device.id.as_uuid())
        .bind(device.user_id.as_uuid())
        .bind(&device.hostname)
        .bind(&device.os)
        .bind(&caps)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError> {
        let archived_at = (room.state == RoomState::Archived).then_some(room.updated_at);
        sqlx::query(
            "INSERT INTO rooms (
                 id, title, mode, state, default_turn_limit, created_by,
                 dri_user_id, governance_policy, project_id, work_item_id,
                 created_at, updated_at, archived_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             ON CONFLICT (id) DO UPDATE SET
                 title = EXCLUDED.title,
                 mode = EXCLUDED.mode,
                 state = EXCLUDED.state,
                 default_turn_limit = EXCLUDED.default_turn_limit,
                 dri_user_id = EXCLUDED.dri_user_id,
                 governance_policy = EXCLUDED.governance_policy,
                 project_id = EXCLUDED.project_id,
                 work_item_id = EXCLUDED.work_item_id,
                 updated_at = EXCLUDED.updated_at,
                 archived_at = EXCLUDED.archived_at",
        )
        .bind(room.id.as_uuid())
        .bind(&room.title)
        .bind(room_mode_str(room.mode))
        .bind(room_state_str(room.state))
        .bind(i16::from(room.default_turn_limit.clamp(1, 20)))
        .bind(room.created_by.as_uuid())
        .bind(room.dri_user_id.map(UserId::as_uuid))
        .bind(Json(&room.governance_policy))
        .bind(room.project_id.map(ProjectId::as_uuid))
        .bind(room.work_item_id.map(WorkItemId::as_uuid))
        .bind(room.created_at)
        .bind(room.updated_at)
        .bind(archived_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError> {
        let maybe_room = sqlx::query(
            "SELECT id, title, mode, state, default_turn_limit, created_by,
                    dri_user_id, governance_policy, project_id, work_item_id,
                    created_at, updated_at
             FROM rooms
             WHERE id = $1",
        )
        .bind(room_id.as_uuid())
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = maybe_room else {
            return Ok(None);
        };

        let limit_i16: i16 = row.try_get("default_turn_limit")?;
        let room = RoomSummary {
            id: RoomId::from_uuid(row.try_get("id")?),
            title: row.try_get("title")?,
            mode: parse_room_mode(row.try_get::<String, _>("mode")?.as_str())?,
            state: parse_room_state(row.try_get::<String, _>("state")?.as_str())?,
            default_turn_limit: u8::try_from(limit_i16).unwrap_or(2),
            created_by: UserId::from_uuid(row.try_get("created_by")?),
            dri_user_id: row
                .try_get::<Option<Uuid>, _>("dri_user_id")?
                .map(UserId::from_uuid),
            governance_policy: row
                .try_get::<Json<RoomGovernancePolicy>, _>("governance_policy")?
                .0,
            project_id: row
                .try_get::<Option<Uuid>, _>("project_id")?
                .map(ProjectId::from_uuid),
            work_item_id: row
                .try_get::<Option<Uuid>, _>("work_item_id")?
                .map(WorkItemId::from_uuid),
            created_at: row.try_get("created_at")?,
            updated_at: row.try_get("updated_at")?,
        };

        if room.state == RoomState::AgentSpeaking {
            sqlx::query(
                "UPDATE turn_runs
                 SET status = 'aborted', abort_reason = 'device_disconnected', ended_at = NOW()
                 WHERE room_id = $1 AND status IN ('queued', 'streaming')",
            )
            .bind(room_id.as_uuid())
            .execute(&self.pool)
            .await?;
        }

        let participants = load_participants(&self.pool, room_id).await?;
        let contexts = load_contexts(&self.pool, room_id).await?;
        let messages = load_messages(&self.pool, room_id).await?;
        let decisions = repo_pg_decisions::load_decisions(&self.pool, room_id).await?;
        let checkpoints = load_checkpoints(&self.pool, room_id).await?;

        Ok(Some(RoomSnapshotPayload {
            room,
            participants,
            contexts,
            messages,
            active_turn: None,
            active_turns: Vec::new(),
            queued_turns: Vec::new(),
            decisions,
            checkpoints,
            inherited_decisions: Vec::new(),
            upstream_evidences: Vec::new(),
        }))
    }

    async fn list_rooms_for_user(&self, user_id: UserId) -> Result<Vec<RoomSummary>, ServerError> {
        list_rooms_for_user(&self.pool, user_id).await
    }

    async fn save_invite(&self, invite: &RoomInvite) -> Result<(), ServerError> {
        sqlx::query(
            "UPDATE rooms
             SET invite_token = $2, invite_expires_at = $3, updated_at = NOW()
             WHERE id = $1",
        )
        .bind(invite.room_id.as_uuid())
        .bind(&invite.invite_token)
        .bind(invite.expires_at)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn find_invite(&self, invite_token: &str) -> Result<Option<RoomInvite>, ServerError> {
        let row = sqlx::query(
            "SELECT id, invite_token, invite_expires_at
             FROM rooms
             WHERE invite_token = $1",
        )
        .bind(invite_token)
        .fetch_optional(&self.pool)
        .await?;

        let Some(row) = row else {
            return Ok(None);
        };
        let Some(token) = row.try_get::<Option<String>, _>("invite_token")? else {
            return Ok(None);
        };
        let Some(expires_at) = row.try_get::<Option<DateTime<Utc>>, _>("invite_expires_at")? else {
            return Ok(None);
        };

        Ok(Some(RoomInvite {
            room_id: RoomId::from_uuid(row.try_get("id")?),
            invite_token: token,
            expires_at,
        }))
    }

    async fn upsert_participant(
        &self,
        participant: &ParticipantSummary,
    ) -> Result<(), ServerError> {
        repo_pg_write::upsert_participant(&self.pool, participant).await
    }

    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError> {
        repo_pg_write::save_context_packet(&self.pool, packet).await
    }

    async fn save_checkpoint(&self, checkpoint: &Checkpoint) -> Result<(), ServerError> {
        repo_pg_write::save_checkpoint(&self.pool, checkpoint).await
    }

    async fn save_turn_run(&self, turn: &TurnRun) -> Result<(), ServerError> {
        repo_pg_write::save_turn_run(&self.pool, turn).await
    }

    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError> {
        repo_pg_write::append_message(&mut *self.pool.acquire().await?, message).await
    }

    async fn save_decision(&self, decision: &DecisionRecord) -> Result<(), ServerError> {
        repo_pg_decisions::save_decision(&self.pool, decision).await
    }

    async fn confirm_decision(&self, change: DecisionConfirmation<'_>) -> Result<(), ServerError> {
        repo_pg_decisions::confirm_decision(&self.pool, change).await
    }

    async fn assess_decision(&self, change: Assessment<'_>) -> Result<(), ServerError> {
        repo_pg_decisions::assess_decision(&self.pool, change).await
    }

    async fn save_evidence(&self, evidence: &EvidenceRecord) -> Result<(), ServerError> {
        repo_pg_decisions::save_evidence(&self.pool, evidence).await
    }

    async fn update_decision_ack(
        &self,
        _room_id: RoomId,
        decision_id: DecisionId,
        ack: &DecisionAck,
    ) -> Result<(), ServerError> {
        repo_pg_write::update_decision_ack(&self.pool, decision_id, ack).await
    }

    async fn list_decisions_for_project(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<DecisionRecord>, ServerError> {
        repo_pg_decisions::list_decisions_for_project(&self.pool, project_id).await
    }

    async fn load_decisions_by_ids(
        &self,
        decision_ids: &[DecisionId],
    ) -> Result<Vec<DecisionRecord>, ServerError> {
        repo_pg_decisions::load_decisions_by_ids(&self.pool, decision_ids).await
    }

    async fn project_member_candidates(
        &self,
        project_id: ProjectId,
        owner: UserId,
    ) -> Result<Vec<ProjectMemberCandidate>, ServerError> {
        repo_pg_projects::member_candidates(&self.pool, project_id, owner).await
    }

    async fn list_projects_for_user(&self, user_id: UserId) -> Result<Vec<Project>, ServerError> {
        repo_pg_projects::list_projects(&self.pool, user_id).await
    }

    async fn save_project_snapshot(
        &self,
        snapshot: &ProjectSnapshot,
        expected_updated_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<(), ServerError> {
        repo_pg_projects::save_snapshot(&self.pool, snapshot, expected_updated_at).await
    }

    async fn load_project_snapshot(
        &self,
        project_id: ProjectId,
    ) -> Result<Option<ProjectSnapshot>, ServerError> {
        repo_pg_projects::load_snapshot(&self.pool, project_id).await
    }

    async fn save_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
        backup: &RoadmapPatchBackup,
    ) -> Result<(), ServerError> {
        repo_pg_projects::save_patch_backup(&self.pool, patch_id, backup).await
    }

    async fn load_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
    ) -> Result<Option<RoadmapPatchBackup>, ServerError> {
        repo_pg_projects::load_patch_backup(&self.pool, patch_id).await
    }
}
