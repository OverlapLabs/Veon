mod calls;
pub use calls::{CallCreation, CallReceipt, CallRepository};
pub(crate) mod search;

use async_trait::async_trait;
use veon_protocol::{
    CallState, Checkpoint, ClientCapability, ContextPacket, DecisionAck, DecisionId,
    DecisionRecord, DeviceId, DirectoryPerson, EvidenceRecord, Milestone, ParticipantSummary,
    Project, ProjectId, ProjectMemberCandidate, ProjectSnapshot, RoadmapPatchId, RoomCreationId,
    RoomId, RoomInvitation, RoomInvitationId, RoomMessage, RoomSnapshotPayload, RoomSummary,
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

/// A discussion and its initial human membership must be visible together.
#[derive(Clone, Copy)]
pub struct DiscussionCreation<'a> {
    pub room: &'a RoomSummary,
    pub creator: &'a ParticipantSummary,
    pub creation_id: Option<RoomCreationId>,
}

impl DiscussionCreation<'_> {
    pub(crate) fn validate(self) -> Result<(), ServerError> {
        if self.room.work_item_id.is_some()
            || self.creator.room_id != self.room.id
            || self.creator.kind != veon_protocol::ParticipantKind::Human
            || self.creator.owner_user_id != self.room.created_by
        {
            return Err(ServerError::InvalidPayload(
                "invalid discussion creator".into(),
            ));
        }
        Ok(())
    }
}

/// The room, its creator and both directions of the work item link are one write.
#[derive(Clone, Copy)]
pub struct TaskRoomCreation<'a> {
    pub room: &'a RoomSummary,
    pub creator: &'a ParticipantSummary,
    pub project_updated_at: chrono::DateTime<chrono::Utc>,
}

impl TaskRoomCreation<'_> {
    pub(crate) fn binding(self) -> Result<(ProjectId, veon_protocol::WorkItemId), ServerError> {
        let room = self.room;
        if let (Some(project), Some(item)) = (room.project_id, room.work_item_id)
            && room.mode == veon_protocol::RoomMode::WorkItem
            && self.creator.kind == veon_protocol::ParticipantKind::Human
            && self.creator.room_id == room.id
            && self.creator.owner_user_id == room.created_by
        {
            return Ok((project, item));
        }
        Err(ServerError::InvalidPayload("invalid task room".into()))
    }

    pub(crate) fn updated_at(self) -> chrono::DateTime<chrono::Utc> {
        self.room
            .created_at
            .max(self.project_updated_at + chrono::Duration::microseconds(1))
    }

    // Early clients could leave a room pointing at an item with no reverse link.
    pub(crate) fn recover(rooms: &[(RoomId, bool)]) -> Result<Option<RoomId>, ServerError> {
        match rooms {
            [] => Ok(None),
            [(id, true)] => Ok(Some(*id)),
            [(_, false)] => Err(ServerError::Forbidden("请先加入已关联的任务群。".into())),
            _ => Err(ServerError::Conflict(
                "有多个历史任务群，请在工单中明确选择关联群聊。".into(),
            )),
        }
    }
}

/// The checkpoint, published terms (including invitations) and timeline entry
/// become visible together. The previous ID is carried by the new decision.
#[derive(Clone, Copy)]
pub struct DecisionConfirmation<'a> {
    pub decision: &'a DecisionRecord,
    pub checkpoint: &'a Checkpoint,
    pub message: &'a RoomMessage,
}

impl DecisionConfirmation<'_> {
    pub(crate) fn validate(self) -> Result<(), ServerError> {
        let Self {
            decision,
            checkpoint,
            message,
        } = self;
        if !decision.status.is_effective_baseline()
            || checkpoint.kind != veon_protocol::CheckpointKind::Decision
            || !checkpoint.resets_context
            || checkpoint.room_id != decision.room_id
            || decision.source_checkpoint_id != Some(checkpoint.id)
            || message.room_id != decision.room_id
            || message.kind != veon_protocol::MessageKind::Decision
            || message.decision_id != Some(decision.id)
            || message.seq != checkpoint.boundary_seq.saturating_add(1)
        {
            return Err(ServerError::InvalidPayload(
                "inconsistent decision confirmation".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn conflict() -> ServerError {
        ServerError::Conflict("确认期间群聊或决策已变化，请刷新后重新核对。".to_owned())
    }
}

/// A missing prior draft always means insert only. Signatures and review
/// positions can change without advancing the draft revision.
#[derive(Clone, Copy)]
pub struct DraftWrite<'a> {
    pub previous: Option<&'a DecisionRecord>,
    pub draft: &'a DecisionRecord,
}

impl DraftWrite<'_> {
    pub(crate) fn conflict() -> ServerError {
        ServerError::Conflict("草案记录已变化，请刷新后核对。".into())
    }
}

/// Append one assessment to a confirmed revision. Never replace its handoff receipts.
#[derive(Clone, Copy)]
pub struct Assessment<'a> {
    pub previous: &'a DecisionRecord,
    pub evidence: &'a [EvidenceRecord],
    pub status: veon_protocol::VerificationStatus,
}

impl Assessment<'_> {
    pub(crate) fn conflict() -> ServerError {
        ServerError::Conflict("验收记录已变化，请核对最新结果后再提交。".to_owned())
    }

    pub(crate) fn append_to(self, record: &mut DecisionRecord) {
        record.verification_status = self.status;
        record
            .evidence_refs
            .extend(self.evidence.iter().map(|ev| ev.id));
        record.evidences.extend_from_slice(self.evidence);
    }
}

/// Storage abstraction decoupling `RoomActor` orchestration from database persistence.
#[async_trait]
pub trait InvitationRepository: Send + Sync {
    async fn invite_teammate(
        &self,
        candidate: RoomInvitation,
    ) -> Result<RoomInvitation, ServerError>;
    async fn invitations(&self, user: UserId) -> Result<Vec<RoomInvitation>, ServerError>;
    async fn find_invitation(
        &self,
        id: RoomInvitationId,
    ) -> Result<Option<RoomInvitation>, ServerError>;
    async fn list_recent_calls(
        &self,
        user: UserId,
        room: Option<RoomId>,
    ) -> Result<Vec<RoomInvitation>, ServerError>;
    async fn update_invitation_state(
        &self,
        id: RoomInvitationId,
        state: CallState,
        decline_note: Option<String>,
    ) -> Result<Option<RoomInvitation>, ServerError>;
    async fn recent_cooldown(
        &self,
        sender: UserId,
        recipient: UserId,
        since: chrono::DateTime<chrono::Utc>,
    ) -> Result<Option<chrono::DateTime<chrono::Utc>>, ServerError>;
    async fn list_directory_people(
        &self,
        requester: UserId,
        query: &str,
    ) -> Result<Vec<DirectoryPerson>, ServerError>;
    async fn find_directory_person(
        &self,
        user_id: UserId,
    ) -> Result<Option<DirectoryPerson>, ServerError>;
    /// Accounts whose pending invitations disappear on admission or archive.
    async fn invitation_audience(
        &self,
        room: RoomId,
        recipient: Option<UserId>,
    ) -> Result<std::collections::HashSet<UserId>, ServerError>;
    async fn dismiss_invitation(
        &self,
        id: RoomInvitationId,
        user: UserId,
    ) -> Result<(), ServerError>;
}

#[async_trait]
pub trait RoomRepository: InvitationRepository + RoomSearchRepository + CallRepository {
    async fn upsert_user(
        &self,
        user: &AuthenticatedUser,
        auth_mode: AuthMode,
    ) -> Result<(), ServerError>;
    async fn upsert_device(&self, device: &DeviceRecord) -> Result<(), ServerError>;
    async fn save_room(&self, room: &RoomSummary) -> Result<(), ServerError>;
    async fn create_discussion(
        &self,
        change: DiscussionCreation<'_>,
    ) -> Result<RoomId, ServerError>;
    async fn created_room(
        &self,
        user_id: UserId,
        creation_id: RoomCreationId,
    ) -> Result<Option<RoomId>, ServerError>;
    async fn create_task_room(&self, change: TaskRoomCreation<'_>) -> Result<RoomId, ServerError>;
    async fn load_room(&self, room_id: RoomId) -> Result<Option<RoomSnapshotPayload>, ServerError>;
    async fn list_rooms_for_user(&self, user_id: UserId) -> Result<Vec<RoomSummary>, ServerError>;
    /// Concurrent copy requests must return the same still-active invite and expiry.
    async fn issue_invite(
        &self,
        candidate: &RoomInvite,
        reuse_active: bool,
    ) -> Result<RoomInvite, ServerError>;
    async fn find_invite(&self, invite_token: &str) -> Result<Option<RoomInvite>, ServerError>;
    /// Detaching the selected decision agent must clear its assignment in the same write.
    async fn upsert_participant(&self, participant: &ParticipantSummary)
    -> Result<(), ServerError>;
    async fn save_context_packet(&self, packet: &ContextPacket) -> Result<(), ServerError>;
    async fn save_checkpoint(&self, checkpoint: &Checkpoint) -> Result<(), ServerError>;
    async fn save_turn_run(&self, turn: &TurnRun) -> Result<(), ServerError>;
    async fn append_message(&self, message: &RoomMessage) -> Result<(), ServerError>;
    async fn save_draft(&self, change: DraftWrite<'_>) -> Result<(), ServerError>;
    async fn confirm_decision(&self, change: DecisionConfirmation<'_>) -> Result<(), ServerError>;
    async fn assess_decision(&self, change: Assessment<'_>) -> Result<(), ServerError>;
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

#[async_trait]
pub trait RoomSearchRepository: Send + Sync {
    async fn search_history(
        &self,
        user: UserId,
        request: &veon_protocol::RoomSearchRequest,
    ) -> Result<veon_protocol::RoomSearchPage, ServerError>;
}
