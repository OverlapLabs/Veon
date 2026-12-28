use std::io::Write as _;
use std::path::Path;

use anyhow::Result;
use veon_bridge::{
    AgentAdapter, AntigravityAdapter, ConversationServiceClient, LocalTurnEvent,
    write_decision_file,
};
use veon_protocol::{
    DecisionId, DecisionSyncPayload, MessageId, MessageKind, ParticipantId, RoomId, RoomMessage,
    SessionAttachMode, TurnRunId, TurnStartPayload,
};

pub fn run_write_decision(
    workspace: &Path,
    room_id: Option<RoomId>,
    session_ref: Option<String>,
    attach_mode: SessionAttachMode,
    content: String,
) -> Result<()> {
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: room_id.unwrap_or_default(),
        participant_id: ParticipantId::new(),
        local_session_ref: session_ref,
        attach_mode,
        content,
        source_message_ids: Vec::new(),
        selected_proposals: Vec::new(),
        discussion_summary: String::new(),
        agent_conclusions: Vec::new(),
        referenced_files: Vec::new(),
        runtime_session_ref: None,
        adapter_kind: Some(veon_protocol::AdapterKind::Antigravity),
        ..Default::default()
    };
    let path = write_decision_file(workspace, &payload)?;
    println!("Decision synced to {}", path.display());
    Ok(())
}

pub async fn run_test_agy(
    workspace: &Path,
    prompt: String,
    resume: Option<String>,
    attach_mode: SessionAttachMode,
    effort: String,
) -> Result<()> {
    let adapter = AntigravityAdapter::from_system()?.with_effort(effort);
    let room_id = RoomId::new();
    let participant_id = ParticipantId::new();
    let request = TurnStartPayload {
        turn_run_id: TurnRunId::new(),
        room_id,
        participant_id,
        local_session_ref: resume,
        runtime_session_ref: None,
        attach_mode,
        model: None,
        reasoning_effort: None,
        round_index: 1,
        round_limit: 2,
        trigger_seq: Some(1),
        code_contexts: Vec::new(),
        discussion_messages: vec![RoomMessage {
            id: MessageId::new(),
            room_id,
            seq: 1,
            sender_participant_id: None,
            kind: MessageKind::Chat,
            content: prompt,
            attachments: Vec::new(),
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            turn_context: None,
            created_at: chrono::Utc::now(),
        }],
        read_only: true,
        ..Default::default()
    };

    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let cancel = tokio_util::sync::CancellationToken::new();

    let printer = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                LocalTurnEvent::SessionBound { session_id } => {
                    println!("\n[SESSION] {session_id}");
                }
                LocalTurnEvent::Status {
                    status_text,
                    active_file,
                } => {
                    println!("\n[STATUS] {status_text} (file={active_file:?})");
                }
                LocalTurnEvent::Delta { text } => {
                    print!("{text}");
                    let _ = std::io::stdout().flush();
                }
                LocalTurnEvent::NeedsReview {
                    redacted_content,
                    findings,
                    ..
                } => {
                    println!(
                        "\n[REVIEW REQUIRED] {} secret(s) detected; redacted preview:\n{}",
                        findings.len(),
                        redacted_content
                    );
                }
                LocalTurnEvent::Done {
                    referenced_files,
                    session_id,
                    ..
                } => {
                    println!(
                        "\n[DONE] session_id={session_id:?} | referenced_files={referenced_files:?}"
                    );
                }
            }
        }
    });

    adapter
        .run_read_only_turn(&request, workspace, tx, cancel)
        .await?;
    let _ = printer.await;
    Ok(())
}

pub async fn run_sync_agy_gui(
    workspace: &Path,
    content: String,
    model: String,
    delete_after: bool,
) -> Result<()> {
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: RoomId::new(),
        participant_id: ParticipantId::new(),
        local_session_ref: None,
        attach_mode: SessionAttachMode::ForkNewSession,
        content,
        source_message_ids: Vec::new(),
        selected_proposals: Vec::new(),
        discussion_summary: String::new(),
        agent_conclusions: Vec::new(),
        referenced_files: Vec::new(),
        runtime_session_ref: None,
        adapter_kind: Some(veon_protocol::AdapterKind::Antigravity),
        ..Default::default()
    };
    let decision_file = write_decision_file(workspace, &payload)?;
    let client = ConversationServiceClient::from_env()?;
    let created = client
        .create_decision_followup(&payload, &decision_file, Some(&model), None)
        .await?;
    println!(
        "Synced decision to {} and created Antigravity GUI conversation {} (title=\"{}\", project={:?})",
        decision_file.display(),
        created.id,
        created.title,
        created.project_id
    );
    if delete_after {
        client.delete_conversation(&created.id).await?;
        println!("Cleaned up test GUI conversation {}", created.id);
    }
    Ok(())
}
