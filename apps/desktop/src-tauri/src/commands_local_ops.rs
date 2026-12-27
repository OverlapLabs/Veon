use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::State;
use veon_bridge::{
    CheckpointSynthesisInput, ContextStalenessReport, DecisionSynthesisInput,
    DeterministicLocalSynthesizer, GitCodeState, LocalRunnerSynthesizer, RoadmapSynthesisInput,
    SynthesizedCheckpoint, SynthesizedDecisionDraft, SynthesizedRoadmapPatch, Synthesizer,
    capture_workspace_git_state, inspect_context_staleness, rebuild_room_projections,
    write_decision_file,
};
use veon_protocol::{
    ContextPacket, DecisionRecord, DecisionSyncPayload, ParticipantId, RoomId, SessionAttachMode,
};

use crate::state::DesktopState;

#[derive(Debug, Deserialize)]
pub struct LocalWritebackArgs {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub decision: DecisionRecord,
    #[serde(default)]
    pub active_decisions: Vec<DecisionRecord>,
    #[serde(default)]
    pub attach_mode: SessionAttachMode,
    #[serde(default)]
    pub local_session_ref: Option<String>,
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
    let mut reports = HashMap::new();
    for ctx in &contexts {
        if let Some(root) = client.workspace_root_for(room_id, ctx.participant_id).await {
            reports.insert(ctx.participant_id, inspect_context_staleness(ctx, &root));
        }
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

#[tauri::command]
pub async fn apply_local_decision_writeback(
    state: State<'_, DesktopState>,
    args: LocalWritebackArgs,
) -> Result<LocalWritebackResult, String> {
    let client = state.active_client().await?;
    let binding = client
        .binding_for(args.room_id, args.participant_id)
        .await
        .ok_or_else(|| "该 Agent 未绑定在当前设备上，无法写入本地投影文件".to_owned())?;

    if args.reset_runtime_session {
        let _ = client.reset_runtime_session(args.room_id, args.participant_id);
    }

    let payload = DecisionSyncPayload {
        decision_id: args.decision.id,
        room_id: args.room_id,
        participant_id: args.participant_id,
        local_session_ref: args.local_session_ref,
        attach_mode: args.attach_mode,
        title: args.decision.title.clone(),
        content: args.decision.content.clone(),
        source_message_ids: args.decision.source_message_ids.clone(),
        selected_proposals: args.decision.selected_proposals.clone(),
        discussion_summary: args.decision.discussion_summary.clone(),
        agent_conclusions: args.decision.agent_conclusions.clone(),
        referenced_files: args.decision.referenced_files.clone(),
        runtime_session_ref: None,
        adapter_kind: Some(binding.adapter.kind()),
        version: args.decision.version.max(1),
        status: args.decision.status,
        rejected_options: args.decision.rejected_options.clone(),
        agent_actions: args.decision.agent_actions.clone(),
        source_checkpoint_id: args.decision.source_checkpoint_id,
        active_decisions: args.active_decisions,
    };

    let decision_file =
        write_decision_file(&binding.workspace_root, &payload).map_err(|e| e.to_string())?;
    let current_file = binding
        .workspace_root
        .join(".veon")
        .join("rooms")
        .join(args.room_id.to_string())
        .join("current.md");
    let file_name = decision_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("current.md");
    let resume_instruction = format!(
        "请读取 @.veon/rooms/{}/decisions/{file_name}（以及 @.veon/rooms/{}/current.md）。它包含已确认的团队契约、否决项、你的行动清单与其他成员边界。请先复述执行步骤并等待确认，再修改代码。",
        args.room_id, args.room_id
    );

    Ok(LocalWritebackResult {
        decision_file_path: decision_file.display().to_string(),
        current_file_path: current_file.display().to_string(),
        resume_instruction,
    })
}

#[tauri::command]
pub async fn rebuild_room_decision_projections(
    state: State<'_, DesktopState>,
    room_id: RoomId,
    participant_id: ParticipantId,
    decisions: Vec<DecisionRecord>,
) -> Result<String, String> {
    let client = state.active_client().await?;
    let root = client
        .workspace_root_for(room_id, participant_id)
        .await
        .ok_or_else(|| "该 Agent 未绑定在当前设备上，无法重建本地投影".to_owned())?;
    let path = rebuild_room_projections(&root, room_id, participant_id, &decisions)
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
        return Arc::new(LocalRunnerSynthesizer::new(
            Some(binding.adapter),
            Some(binding.workspace_root),
        ));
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
