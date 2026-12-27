use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tracing::warn;
use veon_protocol::{
    AgentActionItem, AiProvenance, DecisionKind, ParticipantId, RejectedOption, RoomId,
    SessionAttachMode, TurnRunId, TurnStartPayload,
};

use crate::adapter::{AgentAdapter, LocalTurnEvent};
use crate::error::BridgeError;
use crate::scrubber::scrub_outbound_text;
use crate::synthesizer::{
    CheckpointSynthesisInput, DecisionSynthesisInput, DeterministicLocalSynthesizer,
    RoadmapSynthesisInput, SynthesizedCheckpoint, SynthesizedDecisionDraft,
    SynthesizedRoadmapPatch, Synthesizer,
};
use crate::transport::LocalParticipantBinding;

const SYNTHESIS_TIMEOUT: Duration = Duration::from_secs(45);

/// Local-first synthesizer that attempts strictly Read-Only JSON synthesis via an available
/// local `AgentAdapter` (`synthesizer: "local_agent"`), seamlessly falling back to
/// `DeterministicLocalSynthesizer` (`synthesizer: "local_runner"`) when no CLI runner is mounted
/// or structured parsing fails.
pub struct LocalRunnerSynthesizer {
    adapter: Option<Arc<dyn AgentAdapter>>,
    workspace_root: Option<PathBuf>,
    participant_id: Option<ParticipantId>,
    fallback: DeterministicLocalSynthesizer,
}

impl LocalRunnerSynthesizer {
    pub fn new(adapter: Option<Arc<dyn AgentAdapter>>, workspace_root: Option<PathBuf>) -> Self {
        Self {
            adapter,
            workspace_root,
            participant_id: None,
            fallback: DeterministicLocalSynthesizer,
        }
    }

    pub fn from_binding(binding: LocalParticipantBinding) -> Self {
        Self {
            participant_id: Some(binding.participant_id),
            ..Self::new(Some(binding.adapter), Some(binding.workspace_root))
        }
    }

    async fn run_json_prompt(&self, prompt_body: String) -> Option<String> {
        let adapter = self.adapter.as_ref()?;
        let workspace = self.workspace_root.as_ref()?;
        if !adapter.cli_status().available {
            return None;
        }
        let req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: None,
            runtime_session_ref: None,
            attach_mode: SessionAttachMode::ForkNewSession,
            round_index: 1,
            round_limit: 1,
            read_only: true,
            discussion_messages: vec![veon_protocol::RoomMessage {
                id: veon_protocol::MessageId::new(),
                room_id: RoomId::new(),
                seq: 1,
                sender_participant_id: None,
                kind: veon_protocol::MessageKind::Chat,
                content: prompt_body,
                attachments: Vec::new(),
                referenced_files: Vec::new(),
                mentions: Vec::new(),
                turn_run_id: None,
                reply_to_seq: None,
                is_interrupted: false,
                abort_reason: None,
                created_at: chrono::Utc::now(),
            }],
            ..Default::default()
        };
        let (tx, mut rx) = mpsc::channel(32);
        let cancel = CancellationToken::new();
        let adapter_clone = Arc::clone(adapter);
        let ws_clone = workspace.clone();
        let cancel_clone = cancel.clone();
        let handle = tokio::spawn(async move {
            let _ = adapter_clone
                .run_read_only_turn(&req, &ws_clone, tx, cancel_clone)
                .await;
        });

        let collected = timeout(SYNTHESIS_TIMEOUT, async {
            let mut final_text = None;
            while let Some(ev) = rx.recv().await {
                if let LocalTurnEvent::Done { content, .. } = ev {
                    final_text = Some(content);
                    break;
                }
            }
            final_text
        })
        .await;
        cancel.cancel();
        let _ = handle.await;
        collected.ok().flatten()
    }
}

#[derive(Debug, Deserialize)]
struct RawDecisionJson {
    title: String,
    content: String,
    #[serde(default)]
    decision_kind: Option<DecisionKind>,
    #[serde(default)]
    rejected_options: Vec<RejectedOption>,
    #[serde(default)]
    agent_actions: Vec<AgentActionItem>,
    #[serde(default)]
    inferred_fields: Vec<String>,
    #[serde(default)]
    confidence: Option<f32>,
    #[serde(default)]
    diff_summary: Option<String>,
}

#[async_trait]
impl Synthesizer for LocalRunnerSynthesizer {
    async fn synthesize_decision_draft(
        &self,
        input: &DecisionSynthesisInput,
    ) -> Result<SynthesizedDecisionDraft, BridgeError> {
        let base = self.fallback.synthesize_decision_draft(input).await?;
        let prompt = format!(
            "Return ONLY valid JSON matching {{\"title\":string,\"content\":string,\"decision_kind\":\"implementation\"|\"api_contract\"|\"architecture_migration\",\"rejected_options\":[{{\"option\":string,\"reason\":string}}],\"agent_actions\":[{{\"title\":string,\"target_modules\":[string],\"expected_output\":string,\"boundary\":string}}],\"inferred_fields\":[string],\"confidence\":number,\"diff_summary\":string}}.\nRoom: {}\nDraft baseline:\n{}",
            input.room_title, base.content
        );
        if let Some(raw_reply) = self.run_json_prompt(prompt).await
            && let Some(parsed) = parse_embedded_json::<RawDecisionJson>(&raw_reply)
            && !parsed.content.trim().is_empty()
        {
            return Ok(SynthesizedDecisionDraft {
                title: scrub_outbound_text(&parsed.title).redacted_text,
                content: scrub_outbound_text(&parsed.content).redacted_text,
                decision_kind: parsed.decision_kind.unwrap_or(base.decision_kind),
                source_message_ids: base.source_message_ids.clone(),
                referenced_files: base.referenced_files,
                rejected_options: if parsed.rejected_options.is_empty() {
                    base.rejected_options
                } else {
                    parsed.rejected_options
                },
                agent_actions: if parsed.agent_actions.is_empty() {
                    base.agent_actions
                } else {
                    parsed.agent_actions
                },
                ai_provenance: AiProvenance {
                    synthesizer: "local_agent".to_owned(),
                    synthesizer_participant_id: self.participant_id,
                    source_checkpoint_id: input.source_checkpoint_id,
                    source_message_ids: base.source_message_ids,
                    evidence_refs: base.ai_provenance.evidence_refs,
                    inferred_fields: parsed.inferred_fields,
                    confidence: parsed.confidence.unwrap_or(0.84).clamp(0.0, 1.0),
                    diff_summary: parsed
                        .diff_summary
                        .unwrap_or(base.ai_provenance.diff_summary),
                },
            });
        }
        if self.adapter.is_some() {
            warn!("local agent synthesizer fell back to deterministic local runner");
        }
        Ok(base)
    }

    async fn synthesize_checkpoint_summary(
        &self,
        input: &CheckpointSynthesisInput,
    ) -> Result<SynthesizedCheckpoint, BridgeError> {
        self.fallback.synthesize_checkpoint_summary(input).await
    }

    async fn synthesize_roadmap_patch(
        &self,
        input: &RoadmapSynthesisInput,
    ) -> Result<SynthesizedRoadmapPatch, BridgeError> {
        self.fallback.synthesize_roadmap_patch(input).await
    }
}

fn parse_embedded_json<T: serde::de::DeserializeOwned>(raw: &str) -> Option<T> {
    let trimmed = raw.trim();
    if let Ok(parsed) = serde_json::from_str::<T>(trimmed) {
        return Some(parsed);
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<T>(&trimmed[start..=end]).ok()
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use chrono::Utc;
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, CheckpointKind, DecisionId, DecisionRecord,
        DecisionStatus, MessageId, MessageKind, ParticipantKind, ParticipantStatus,
        ParticipantSummary, Project, ProjectId, ProjectSnapshot, RoomMessage, UserId,
        VerificationStatus,
    };

    use super::*;
    use crate::{AdapterCliStatus, DiscoveredSession, WriteBackOutcome};

    struct DraftAdapter(&'static str);

    #[async_trait]
    impl AgentAdapter for DraftAdapter {
        fn kind(&self) -> AdapterKind {
            AdapterKind::Custom
        }

        fn capability_mode(&self) -> AdapterCapabilityMode {
            AdapterCapabilityMode::Active
        }

        fn cli_status(&self) -> AdapterCliStatus {
            AdapterCliStatus {
                adapter_kind: self.kind(),
                cli_name: "test".to_owned(),
                available: true,
                resolved_path: None,
                configured_path: None,
                install_hint: None,
            }
        }

        async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
            Ok(Vec::new())
        }

        async fn run_read_only_turn(
            &self,
            request: &TurnStartPayload,
            _workspace_root: &Path,
            tx: mpsc::Sender<LocalTurnEvent>,
            _cancel: CancellationToken,
        ) -> Result<(), BridgeError> {
            assert!(request.read_only);
            tx.send(LocalTurnEvent::Done {
                content: self.0.to_owned(),
                referenced_files: Vec::new(),
                session_id: Some("private-session".to_owned()),
            })
            .await
            .map_err(|err| BridgeError::Internal(err.to_string()))
        }

        async fn write_back_decision(
            &self,
            _workspace_root: &Path,
            _payload: &veon_protocol::DecisionSyncPayload,
        ) -> Result<WriteBackOutcome, BridgeError> {
            Err(BridgeError::Internal("unexpected write-back".to_owned()))
        }
    }

    #[tokio::test]
    async fn only_successful_agent_drafts_name_the_bound_participant() -> Result<(), BridgeError> {
        let room_id = RoomId::new();
        let participant_id = ParticipantId::new();
        let input = DecisionSynthesisInput {
            room_title: "Example".to_owned(),
            source_checkpoint_id: None,
            messages: Vec::new(),
            participants: Vec::new(),
            contexts: Vec::new(),
            anchor_message_ids: Vec::new(),
        };
        let bound = |reply| {
            LocalRunnerSynthesizer::from_binding(LocalParticipantBinding {
                room_id,
                participant_id,
                workspace_root: PathBuf::from("/private-workspace"),
                adapter: Arc::new(DraftAdapter(reply)),
            })
        };
        let success =
            bound(r#"{"title":"A","content":"B","synthesizer_participant_id":"ignored"}"#)
                .synthesize_decision_draft(&input)
                .await?;
        let mut wire = serde_json::to_value(&success.ai_provenance)?;
        assert_eq!(wire["synthesizer"], "local_agent");
        assert_eq!(
            wire["synthesizer_participant_id"],
            participant_id.to_string()
        );
        assert!(!wire.to_string().contains("private-"));

        // An older saved agent draft has no participant id. Keep that absence on re-save.
        if let Some(fields) = wire.as_object_mut() {
            fields.remove("synthesizer_participant_id");
        }
        let historical: AiProvenance = serde_json::from_value(wire.clone())?;
        assert_eq!(serde_json::to_value(historical)?, wire);

        let fallback = bound("invalid JSON")
            .synthesize_decision_draft(&input)
            .await?;
        let wire = serde_json::to_value(&fallback.ai_provenance)?;
        assert_eq!(wire["synthesizer"], "local_runner");
        assert!(wire.get("synthesizer_participant_id").is_none());
        Ok(())
    }

    fn sample_agent(
        room_id: RoomId,
        uid: UserId,
        name: &str,
        role: &str,
        adapter: AdapterKind,
    ) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
            kind: ParticipantKind::Agent,
            display_name: name.to_owned(),
            owner_user_id: uid,
            device_id: None,
            adapter_kind: Some(adapter),
            capability_mode: Some(AdapterCapabilityMode::Active),
            attach_mode: None,
            local_session_ref: None,
            role_tag: Some(role.to_owned()),
            model: None,
            reasoning_effort: None,
            status: ParticipantStatus::Live,
            has_approved_context: true,
        }
    }

    fn sample_message(
        room_id: RoomId,
        seq: i64,
        sender: ParticipantId,
        content: &str,
        file: &str,
    ) -> RoomMessage {
        RoomMessage {
            id: MessageId::new(),
            room_id,
            seq,
            sender_participant_id: Some(sender),
            kind: MessageKind::Chat,
            content: content.to_owned(),
            attachments: Vec::new(),
            referenced_files: vec![file.to_owned()],
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            is_interrupted: false,
            abort_reason: None,
            created_at: Utc::now(),
        }
    }

    #[tokio::test]
    async fn manual_summary_quotes_only_visible_sources_as_discussion() -> Result<(), BridgeError> {
        let room = RoomId::new();
        let agent = sample_agent(room, UserId::new(), "Alex", "backend", AdapterKind::Codex);
        let mut messages: Vec<_> = (1..=9)
            .map(|seq| sample_message(room, seq, agent.id, "建议先做原型", "prototype.ts"))
            .collect();
        messages[0].referenced_files = vec!["old.ts".to_owned()];
        messages[7].content = "不同意第一版提议".to_owned();
        messages[8].content = "下周可以吗？ API_KEY=sensitivedata".to_owned();
        let ids: Vec<_> = messages[1..].iter().map(|m| m.id).collect();
        let preview = DeterministicLocalSynthesizer
            .synthesize_checkpoint_summary(&CheckpointSynthesisInput {
                kind: CheckpointKind::ManualCheckpoint,
                source_checkpoint_id: None,
                messages,
                participants: vec![agent],
            })
            .await?;
        assert_eq!(preview.title, "讨论小结");
        assert!(preview.summary.contains("### 讨论要点"));
        assert!(preview.summary.contains("### 分歧"));
        assert!(preview.summary.contains("### 待确认"));
        assert!(preview.summary.contains("**Alex**（#9） 下周可以吗？"));
        assert!(!preview.summary.contains("sensitivedata"));
        assert_eq!(preview.source_message_ids, ids);
        assert_eq!(preview.ai_provenance.source_message_ids, ids);
        assert_eq!(preview.ai_provenance.evidence_refs, ["prototype.ts"]);
        assert!(preview.ai_provenance.diff_summary.contains("裁剪 #2 之前"));
        Ok(())
    }

    #[tokio::test]
    async fn deterministic_synthesizer_extracts_decision_and_progressive_roadmap_patch()
    -> Result<(), Box<dyn std::error::Error>> {
        let synth = DeterministicLocalSynthesizer;
        let room_id = RoomId::new();
        let uid = UserId::new();
        let backend = sample_agent(room_id, uid, "Codex", "backend", AdapterKind::Codex);
        let frontend = sample_agent(room_id, uid, "Claude", "desktop", AdapterKind::ClaudeCode);

        let draft = synth
            .synthesize_decision_draft(&DecisionSynthesisInput {
                room_title: "Pagination Alignment".to_owned(),
                source_checkpoint_id: None,
                messages: vec![
                    sample_message(
                        room_id,
                        1,
                        backend.id,
                        "建议 API 返回 next_cursor。\n- 不采用 offset 分页，因为实时写入会跳行。",
                        "crates/veon-protocol/src/ws/mod.rs",
                    ),
                    sample_message(
                        room_id,
                        2,
                        frontend.id,
                        "前端桌面端配合接入无限滚动列表。",
                        "apps/desktop/src/components/MessageFeed.tsx",
                    ),
                ],
                participants: vec![backend, frontend],
                contexts: Vec::new(),
                anchor_message_ids: Vec::new(),
            })
            .await?;

        assert_eq!(draft.decision_kind, DecisionKind::ApiContract);
        assert_eq!(draft.rejected_options.len(), 1);
        assert_eq!(draft.agent_actions.len(), 2);
        assert_eq!(draft.ai_provenance.synthesizer, "local_runner");
        assert_eq!(draft.ai_provenance.synthesizer_participant_id, None);
        assert_ne!(draft.ai_provenance.inferred_fields.len(), 0);

        let decision = DecisionRecord {
            id: DecisionId::new(),
            room_id,
            author_user_id: uid,
            title: draft.title.clone(),
            content: draft.content.clone(),
            decision_kind: draft.decision_kind,
            source_message_ids: draft.source_message_ids.clone(),
            selected_proposals: Vec::new(),
            discussion_summary: String::new(),
            agent_conclusions: Vec::new(),
            referenced_files: draft.referenced_files.clone(),
            version: 1,
            status: DecisionStatus::Confirmed,
            rejected_options: draft.rejected_options.clone(),
            agent_actions: draft.agent_actions.clone(),
            source_checkpoint_id: None,
            evidence_refs: Vec::new(),
            evidences: Vec::new(),
            ai_provenance: Some(draft.ai_provenance),
            supersedes_decision_id: None,
            required_approver_user_ids: Vec::new(),
            approved_by_user_ids: vec![uid],
            confirmed_by_user_id: Some(uid),
            confirmed_at: Some(Utc::now()),
            emergency_override: false,
            emergency_reason: None,
            verification_status: VerificationStatus::Unknown,
            created_at: Utc::now(),
            acks: Vec::new(),
        };

        let mut input = RoadmapSynthesisInput {
            decision,
            project_snapshot: sample_project(uid),
        };
        let patch = synth.synthesize_roadmap_patch(&input).await?;

        assert_eq!(patch.operations.len(), 3);
        assert_eq!(patch.ai_provenance.synthesizer_participant_id, None);
        assert_ne!(patch.ai_provenance.inferred_fields.len(), 0);

        check_roadmap_replay(&synth, &mut input).await?;

        let cp = synth
            .synthesize_checkpoint_summary(&CheckpointSynthesisInput {
                kind: CheckpointKind::ManualCheckpoint,
                source_checkpoint_id: None,
                messages: Vec::new(),
                participants: Vec::new(),
            })
            .await?;
        assert_eq!(cp.kind, CheckpointKind::ManualCheckpoint);
        assert_eq!(cp.ai_provenance.synthesizer_participant_id, None);
        Ok(())
    }

    fn sample_project(uid: UserId) -> ProjectSnapshot {
        let project_id = ProjectId::new();
        ProjectSnapshot {
            member_candidates: Vec::new(),
            project: Project {
                id: project_id,
                name: "Veon".to_owned(),
                repository: None,
                status: veon_protocol::ProjectStatus::Active,
                goal: None,
                start_date: None,
                due_date: None,
                members: Vec::new(),
                created_by: uid,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            },
            milestones: Vec::new(),
            work_items: Vec::new(),
            patches: Vec::new(),
            decisions: Vec::new(),
        }
    }

    async fn check_roadmap_replay(
        synth: &DeterministicLocalSynthesizer,
        input: &mut RoadmapSynthesisInput,
    ) -> Result<(), Box<dyn std::error::Error>> {
        use veon_protocol::RoadmapPatchOp;
        input.decision.agent_actions.clear();
        input.decision.author_user_id = "00000000-0000-0000-0000-000000000000".parse()?;
        let initial = synth.synthesize_roadmap_patch(input).await?;
        let RoadmapPatchOp::CreateWorkItem(item) = &initial.operations[1] else {
            return Err("expected a work item".into());
        };
        assert_eq!(item.owner_user_id, None);
        input
            .project_snapshot
            .work_items
            .push(item.as_ref().clone());
        let same = synth.synthesize_roadmap_patch(input).await?;
        assert_eq!(same.operations.len(), 0);
        input.decision.supersedes_decision_id = Some(input.decision.id);
        input.decision.id = DecisionId::new();
        let revision = synth.synthesize_roadmap_patch(input).await?;
        assert_eq!(
            revision.operations,
            vec![RoadmapPatchOp::UpdateWorkItemScope {
                work_item_id: item.id,
                target_outcome: item.target_outcome.clone(),
                acceptance_criteria: item.acceptance_criteria.clone(),
            }]
        );
        input
            .project_snapshot
            .decisions
            .push(input.decision.clone());
        input.decision.supersedes_decision_id = Some(input.decision.id);
        input.decision.id = DecisionId::new();
        let skipped = synth.synthesize_roadmap_patch(input).await?;
        assert_eq!(skipped.operations, revision.operations);
        Ok(())
    }
}
