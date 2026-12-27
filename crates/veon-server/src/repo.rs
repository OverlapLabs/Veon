use async_trait::async_trait;
use veon_protocol::{
    Checkpoint, ClientCapability, ContextPacket, DecisionAck, DecisionId, DecisionRecord, DeviceId,
    EvidenceRecord, Milestone, ParticipantSummary, Project, ProjectId, ProjectMemberCandidate,
    ProjectSnapshot, RoadmapPatchId, RoomId, RoomMessage, RoomSnapshotPayload, RoomSummary,
    TurnRun, UserId, WorkItem,
};

use crate::actor::RoomInvite;
use crate::auth::AuthenticatedUser;
use crate::config::AuthMode;
use crate::error::ServerError;

pub use crate::repo_memory::InMemoryRoomRepository;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRecord {
    pub id: DeviceId,
    pub user_id: UserId,
    pub hostname: String,
    pub os: String,
    pub capabilities: Vec<ClientCapability>,
}

pub type RoadmapPatchBackup = (Vec<Milestone>, Vec<WorkItem>);

/// Storage abstraction decoupling `RoomActor` orchestration from database persistence.
#[async_trait]
pub trait RoomRepository: Send + Sync {
    async fn upsert_user(
        &self,
        user: &AuthenticatedUser,
        auth_mode: AuthMode,
    ) -> Result<(), ServerError>;
    async fn upsert_device(&self, device: &DeviceRecord) -> Result<(), ServerError>;
    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError>;
    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError>;
    async fn list_rooms_for_user(&self, user_id: UserId) -> Result<Vec<RoomSummary>, ServerError>;
    async fn save_invite(&self, invite: &RoomInvite) -> Result<(), ServerError>;
    async fn find_invite(&self, invite_token: &str) -> Result<Option<RoomInvite>, ServerError>;
    /// Detaching the selected decision agent must clear its assignment in the same write.
    async fn upsert_participant(&self, participant: &ParticipantSummary)
    -> Result<(), ServerError>;
    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError>;
    async fn save_checkpoint(&self, checkpoint: &Checkpoint) -> Result<(), ServerError>;
    async fn save_turn_run(&self, turn: &TurnRun) -> Result<(), ServerError>;
    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError>;
    async fn save_decision(&self, decision: &DecisionRecord) -> Result<(), ServerError>;
    async fn save_evidence(&self, evidence: &EvidenceRecord) -> Result<(), ServerError>;
    async fn update_decision_ack(
        &self,
        room_id: RoomId,
        decision_id: DecisionId,
        ack: &DecisionAck,
    ) -> Result<(), ServerError>;
    async fn list_decisions_for_project(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<DecisionRecord>, ServerError>;
    async fn load_decisions_by_ids(
        &self,
        decision_ids: &[DecisionId],
    ) -> Result<Vec<DecisionRecord>, ServerError>;
    async fn project_member_candidates(
        &self,
        project_id: ProjectId,
        owner: UserId,
    ) -> Result<Vec<ProjectMemberCandidate>, ServerError>;
    async fn list_projects_for_user(&self, user_id: UserId) -> Result<Vec<Project>, ServerError>;
    /// Create only when the expected timestamp is absent, otherwise replace only
    /// the version used for authorization and validation.
    async fn save_project_snapshot(
        &self,
        snapshot: &ProjectSnapshot,
        expected_updated_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<(), ServerError>;
    async fn load_project_snapshot(
        &self,
        project_id: ProjectId,
    ) -> Result<Option<ProjectSnapshot>, ServerError>;
    async fn save_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
        backup: &RoadmapPatchBackup,
    ) -> Result<(), ServerError>;
    async fn load_roadmap_patch_backup(
        &self,
        patch_id: RoadmapPatchId,
    ) -> Result<Option<RoadmapPatchBackup>, ServerError>;
}
