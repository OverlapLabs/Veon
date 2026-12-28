use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::State;
use veon_bridge::writeback::{
    handoff_invitation, handoff_path, handoff_payload, rebuild_for_participant, resume_instruction,
};
use veon_bridge::{
    CheckpointSynthesisInput, ContextStalenessReport, DecisionSynthesisInput,
    DeterministicLocalSynthesizer, GitCodeState, LocalParticipantBinding, LocalRunnerSynthesizer,
    RoadmapSynthesisInput, SynthesizedCheckpoint, SynthesizedDecisionDraft,
    SynthesizedRoadmapPatch, Synthesizer, capture_workspace_git_state,
    inspect_context_staleness_with_session, write_decision_file,
};
use veon_protocol::{
    ContextPacket, DecisionRecord, ParticipantId, ParticipantStatus, ParticipantSummary, RoomId,
    RoomSnapshotPayload, SessionAttachMode,
};

use crate::http_proxy::get_json;
use crate::state::DesktopState;

#[derive(Debug, Deserialize)]
pub struct LocalWritebackArgs {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub decision: DecisionRecord,
    #[serde(default)]
    pub attach_mode: SessionAttachMode,
    #[serde(default)]
    pub reset_runtime_session: bool,
}

#[derive(Debug, Serialize)]
pub struct LocalWritebackResult {
    pub decision_file_path: String,
    pub current_file_path: String,
    pub resume_instruction: String,
}

#[tauri::command]
pub async fn check_room_context_staleness(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    contexts: Vec<ContextPacket>,
) -> Result<HashMap<ParticipantId, ContextStalenessReport>, String> {
    let Ok(client) = state.active_client().await else {
        return Ok(HashMap::new());
    };
    let mut bound = Vec::new();
    let mut needs_session_scan = false;
    for ctx in &contexts {
        if let Some(binding) = client.binding_for(room_id, ctx.participant_id).await {
            if ctx.local_session_ref.is_some() && ctx.source_session_updated_at.is_some() {
                needs_session_scan = true;
            }
            bound.push((ctx, binding));
        }
    }

    let session_timestamps: HashMap<(veon_protocol::AdapterKind, String), chrono::DateTime<chrono::Utc>> =
        if needs_session_scan {
            state
                .registry
                .discover_all(usize::MAX)
                .await
                .into_iter()
                .map(|s| ((s.adapter_kind, s.session_id), s.updated_at))
                .collect()
        } else {
            HashMap::new()
        };

    let mut reports = HashMap::new();
    for (ctx, binding) in bound {
        let current_session_updated_at = ctx.local_session_ref.as_deref().and_then(|session_id| {
            session_timestamps
                .get(&(binding.adapter.kind(), session_id.to_owned()))
                .copied()
        });
        reports.insert(
            ctx.participant_id,
            inspect_context_staleness_with_session(
                ctx,
                &binding.workspace_root,
                current_session_updated_at,
            ),
        );
    }
    Ok(reports)
}

#[tauri::command]
pub async fn capture_participant_git_state(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<Option<GitCodeState>, String> {
    let Ok(client) = state.active_client().await else {
        return Ok(None);
    };
    let Some(root) = client.workspace_root_for(room_id, participant_id).await else {
        return Ok(None);
    };
    Ok(Some(capture_workspace_git_state(&root)))
}

#[tauri::command]
pub async fn get_room_auto_writeback(
    state: State<'_, DesktopState>,
    room_id: RoomId,
) -> Result<bool, String> {
    state
        .local_state
        .get_room_auto_writeback(room_id)
        .map(|v| v.unwrap_or(false))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_room_auto_writeback(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    enabled: bool,
) -> Result<(), String> {
    state
        .local_state
        .set_room_auto_writeback(room_id, enabled)
        .map_err(|e| e.to_string())
}

// A revision can land while the drawer is open. Always project the latest server snapshot.
async fn projection_source(
    state: &DesktopState,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<
    (
        LocalParticipantBinding,
        ParticipantSummary,
        Vec<DecisionRecord>,
    ),
    String,
> {
    let snapshot: RoomSnapshotPayload =
        get_json(state, &format!("/api/v1/rooms/{room_id}?limit=0")).await?;
    if snapshot.room.id != room_id {
        return Err("群聊信息已变更，请刷新后重试".to_owned());
    }
    if snapshot.room.state == veon_protocol::RoomState::Archived {
        return Err("群聊已归档，无法写入交接。".to_owned());
    }
    let participant = snapshot
        .participants
        .into_iter()
        .find(|p| {
            p.id == participant_id
                && p.room_id == room_id
                && p.status != ParticipantStatus::Detached
        })
        .ok_or_else(|| "该 Agent 已离开当前群聊".to_owned())?;
    let binding = state
        .active_client()
        .await?
        .verified_binding(&participant)
        .await
        .ok_or_else(|| "无法确认该 Agent 是本人在本机绑定的会话".to_owned())?;
    let mut records = snapshot.decisions;
    records.extend(snapshot.inherited_decisions);
    Ok((binding, participant, records))
}

#[tauri::command]
pub async fn apply_local_decision_writeback(
    state: State<'_, DesktopState>,
    args: LocalWritebackArgs,
) -> Result<LocalWritebackResult, String> {
    let client = state.active_client().await?;
    let (binding, participant, records) =
        projection_source(&state, args.room_id, args.participant_id).await?;
    let decision = records
        .iter()
        .find(|d| {
            d.room_id == args.room_id
                && d.id == args.decision.id
                && d.version == args.decision.version
                && handoff_invitation(d, &participant).is_some()
        })
        .ok_or_else(|| "该交接已失效，请刷新后查看最新决策".to_owned())?;
    let runtime = if args.reset_runtime_session {
        None
    } else {
        state
            .local_state
            .get_runtime_session_id(args.room_id, args.participant_id)
            .map_err(|e| e.to_string())?
    };
    let mut payload = handoff_payload(decision, &participant, runtime);
    payload.attach_mode = args.attach_mode;
    payload.adapter_kind = Some(binding.adapter.kind());
    payload.active_decisions = records;
    write_decision_file(&binding.workspace_root, &payload).map_err(|e| e.to_string())?;
    if args.reset_runtime_session {
        client
            .reset_runtime_session(args.room_id, args.participant_id)
            .map_err(|e| e.to_string())?;
    }
    let current_file = binding
        .workspace_root
        .join(".veon")
        .join("rooms")
        .join(args.room_id.to_string())
        .join("current.md");
    Ok(LocalWritebackResult {
        decision_file_path: handoff_path(&payload),
        current_file_path: current_file.display().to_string(),
        resume_instruction: resume_instruction(&payload),
    })
}

#[tauri::command]
pub async fn rebuild_room_decision_projections(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<String, String> {
    let (binding, participant, records) =
        projection_source(&state, room_id, participant_id).await?;
    let root = binding.workspace_root;
    let runtime = state
        .local_state
        .get_runtime_session_id(room_id, participant_id)
        .map_err(|e| e.to_string())?;
    let path = rebuild_for_participant(&root, &participant, &records, runtime.as_deref())
        .map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[tauri::command]
pub async fn reset_agent_runtime_session(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
) -> Result<(), String> {
    let client = state.active_client().await?;
    client
        .reset_runtime_session(room_id, participant_id)
        .map_err(|e| e.to_string())
}

async fn resolve_synthesizer(
    state: &DesktopState,
    room_id: Option<RoomId>,
    participant_id: Option<ParticipantId>,
) -> Arc<dyn Synthesizer> {
    if let (Some(rid), Some(pid)) = (room_id, participant_id)
        && let Ok(client) = state.active_client().await
        && let Some(binding) = client.binding_for(rid, pid).await
    {
        return Arc::new(LocalRunnerSynthesizer::from_binding(binding));
    }
    Arc::new(DeterministicLocalSynthesizer)
}

#[tauri::command]
pub async fn synthesize_decision_draft(
    state: State<'_, DesktopState>,
    room_id: Option<RoomId>,
    participant_id: Option<ParticipantId>,
    input: DecisionSynthesisInput,
) -> Result<SynthesizedDecisionDraft, String> {
    let synth = resolve_synthesizer(&state, room_id, participant_id).await;
    synth
        .synthesize_decision_draft(&input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn synthesize_checkpoint_summary(
    state: State<'_, DesktopState>,
    room_id: Option<RoomId>,
    participant_id: Option<ParticipantId>,
    input: CheckpointSynthesisInput,
) -> Result<SynthesizedCheckpoint, String> {
    let synth = resolve_synthesizer(&state, room_id, participant_id).await;
    synth
        .synthesize_checkpoint_summary(&input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn synthesize_roadmap_patch(
    state: State<'_, DesktopState>,
    room_id: Option<RoomId>,
    participant_id: Option<ParticipantId>,
    input: RoadmapSynthesisInput,
) -> Result<SynthesizedRoadmapPatch, String> {
    let synth = resolve_synthesizer(&state, room_id, participant_id).await;
    synth
        .synthesize_roadmap_patch(&input)
        .await
        .map_err(|e| e.to_string())
}
