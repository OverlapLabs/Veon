use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use veon_protocol::TurnStartPayload;

use crate::error::BridgeError;
use crate::extractor::context_packet_is_stale;
use crate::runners::prompt_attachments::{format_attachment_summary, materialize_turn_images};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedTurnPrompt {
    pub prompt: String,
    pub image_paths: Vec<PathBuf>,
}

/// Builds a concise, read-only, anti-fluff group A2A prompt from a `TurnStartPayload`.
pub fn build_turn_prompt(req: &TurnStartPayload) -> String {
    render_turn_prompt(req, &[])
}

/// Materializes room images inside the attached workspace and prepares a prompt that points
/// every agent at those files. Codex receives the same paths as native `localImage` inputs.
pub fn prepare_turn_prompt(
    req: &TurnStartPayload,
    workspace_root: &Path,
) -> Result<PreparedTurnPrompt, BridgeError> {
    let image_paths = materialize_turn_images(req, workspace_root)?;

    let mut prompt = render_turn_prompt(req, &image_paths);
    let stale_context = req
        .code_contexts
        .iter()
        .any(|context| context_packet_is_stale(context, workspace_root));
    if stale_context {
        prompt.push_str(
            "\n\n## Staleness Guard\nAt least one approved L0 code packet no longer matches the current HEAD or dirty-file set. Refresh L0 before relying on it.\n",
        );
    }
    Ok(PreparedTurnPrompt {
        prompt,
        image_paths,
    })
}

fn render_turn_prompt(req: &TurnStartPayload, image_paths: &[PathBuf]) -> String {
    let mut out = String::new();
    let _ = writeln!(
        out,
        "[Veon Group Alignment — Turn {}/{} | STRICTLY READ-ONLY]",
        req.round_index, req.round_limit
    );
    out.push_str(
        "Rules:\n\
         - You are participating in a Veon team group chat alongside teammates and their agents.\n\
         - DO NOT edit files or run mutating commands. You may inspect local repository files read-only to verify facts.\n\
         - Prefer built-in read-only file/search tools over shell commands when inspecting the workspace.\n\
         - Attached images are available as local visual inputs. Inspect every listed image before drawing conclusions.\n\
         - Skip pleasantries or generic agreement. Provide concrete code facts (with exact file paths), highlight mismatches/blind spots, or ask a sharp question.\n\
         - Mention `@OtherAgent` if you want another agent to answer next.\n\n",
    );

    render_decision_baseline(&mut out, req);
    if let Some(summary) = req
        .round_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = writeln!(out, "## Latest Round Checkpoint\n{summary}\n");
    }
    render_pinned_checkpoints(&mut out, req);
    render_code_state(&mut out, req);
    render_discussion_delta(&mut out, req, image_paths);

    out.push_str("Respond concisely for the group room.");
    out
}

fn render_decision_baseline(out: &mut String, req: &TurnStartPayload) {
    if req.baseline_decisions.is_empty() && req.upstream_evidences.is_empty() {
        return;
    }
    out.push_str("## Active Decision Baseline\n");
    for decision in &req.baseline_decisions {
        let heading = if decision.title.trim().is_empty() {
            decision.content.trim()
        } else {
            decision.title.trim()
        };
        let _ = writeln!(
            out,
            "- [{} v{}] {}",
            decision.status_label(),
            decision.version.max(1),
            heading
        );
        if !decision.title.trim().is_empty() && decision.content.trim() != decision.title.trim() {
            let _ = writeln!(out, "  Contract: {}", decision.content.trim());
        }
        if !decision.rejected_options.is_empty() {
            let rejected: Vec<_> = decision
                .rejected_options
                .iter()
                .map(|opt| format!("{} ({})", opt.option, opt.reason))
                .collect();
            let _ = writeln!(out, "  Rejected (do NOT revisit): {}", rejected.join("; "));
        }
    }
    if !req.upstream_evidences.is_empty() {
        out.push_str("### Upstream Verification Evidences\n");
        for ev in &req.upstream_evidences {
            let _ = writeln!(out, "- [{}] {}: {}", ev.kind, ev.reference, ev.summary);
        }
    }
    out.push('\n');
}

fn render_pinned_checkpoints(out: &mut String, req: &TurnStartPayload) {
    if req.pinned_checkpoints.is_empty() {
        return;
    }
    out.push_str("## Open Blockers and Current Round Artifacts\n");
    for checkpoint in &req.pinned_checkpoints {
        let _ = writeln!(
            out,
            "- [{}] {} — {}",
            checkpoint.kind_label(),
            checkpoint.title.trim(),
            checkpoint.summary.trim()
        );
    }
    out.push('\n');
}

fn render_code_state(out: &mut String, req: &TurnStartPayload) {
    if req.code_contexts.is_empty() {
        return;
    }
    out.push_str("## Code State (L0)\n");
    for ctx in &req.code_contexts {
        let dirty = if ctx.dirty_files.is_empty() {
            "clean"
        } else {
            "changed"
        };
        let _ = writeln!(
            out,
            "- [{}] {} (repo: {}; branch: {}; HEAD: {}; dirty: {}; test: {}; build: {})",
            ctx.tool_name,
            ctx.summary.trim(),
            ctx.repo_identifier.as_deref().unwrap_or("unknown"),
            ctx.branch_name.as_deref().unwrap_or("unknown"),
            ctx.head_commit.as_deref().unwrap_or("unknown"),
            dirty,
            ctx.test_status.as_deref().unwrap_or("unknown"),
            ctx.build_status.as_deref().unwrap_or("unknown")
        );
        if !ctx.files.is_empty() {
            let _ = writeln!(out, "  Files: {}", ctx.files.join(", "));
        }
        if !ctx.assumptions.is_empty() {
            let _ = writeln!(out, "  Assumptions: {}", ctx.assumptions.join("; "));
        }
    }
    out.push('\n');
}

fn render_discussion_delta(out: &mut String, req: &TurnStartPayload, image_paths: &[PathBuf]) {
    if req.discussion_messages.is_empty() {
        return;
    }
    out.push_str("## Recent Room Messages (L1 Delta)\n");
    let mut image_index = 0;
    for msg in &req.discussion_messages {
        let text = msg.content.trim();
        let summary = format_attachment_summary(&msg.attachments, image_paths, &mut image_index);
        match (text.is_empty(), summary) {
            (false, Some(summary)) => {
                let _ = writeln!(out, "- [#{}] {text} {summary}", msg.seq);
            }
            (true, Some(summary)) => {
                let _ = writeln!(out, "- [#{}] {summary}", msg.seq);
            }
            (_, None) => {
                let _ = writeln!(out, "- [#{}] {text}", msg.seq);
            }
        }
    }
    out.push('\n');
}

trait PromptLabel {
    fn status_label(&self) -> &'static str;
    fn kind_label(&self) -> &'static str;
}

impl PromptLabel for veon_protocol::DecisionRecord {
    fn status_label(&self) -> &'static str {
        match self.status {
            veon_protocol::DecisionStatus::Draft => "draft",
            veon_protocol::DecisionStatus::Confirmed => "confirmed",
            veon_protocol::DecisionStatus::Superseded => "superseded",
        }
    }

    fn kind_label(&self) -> &'static str {
        "decision"
    }
}

impl PromptLabel for veon_protocol::Checkpoint {
    fn status_label(&self) -> &'static str {
        "checkpoint"
    }

    fn kind_label(&self) -> &'static str {
        match self.kind {
            veon_protocol::CheckpointKind::Decision => "decision",
            veon_protocol::CheckpointKind::Handoff => "handoff",
            veon_protocol::CheckpointKind::ScopeChange => "scope_change",
            veon_protocol::CheckpointKind::ManualCheckpoint => "manual_checkpoint",
            veon_protocol::CheckpointKind::Artifact => "artifact",
            veon_protocol::CheckpointKind::Blocked => "blocked",
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use chrono::Utc;
    use veon_protocol::{
        ContextPacket, ContextPacketId, MessageAttachment, MessageId, MessageKind, ParticipantId,
        RoomId, RoomMessage, SessionAttachMode, TurnRunId,
    };

    use super::*;
    use crate::runners::prompt_attachments::safe_attachment_name;

    fn request_with_messages(messages: Vec<RoomMessage>) -> TurnStartPayload {
        TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            local_session_ref: Some("sess-1".to_owned()),
            runtime_session_ref: None,
            attach_mode: SessionAttachMode::ContinueInPlace,
            model: None,
            reasoning_effort: None,
            round_index: 1,
            round_limit: 2,
            trigger_seq: Some(1),
            code_contexts: vec![],
            discussion_messages: messages,
            read_only: true,
            ..Default::default()
        }
    }

    #[test]
    fn prompt_includes_read_only_guard_l0_context_and_l1_delta() {
        let room_id = RoomId::new();
        let pid = ParticipantId::new();
        let req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id,
            participant_id: pid,
            local_session_ref: Some("sess-1".to_owned()),
            runtime_session_ref: None,
            attach_mode: SessionAttachMode::ContinueInPlace,
            model: None,
            reasoning_effort: None,
            round_index: 1,
            round_limit: 2,
            trigger_seq: Some(1),
            round_summary: Some("Check Redis lock contention next.".to_owned()),
            code_contexts: vec![ContextPacket {
                id: ContextPacketId::new(),
                room_id,
                participant_id: pid,
                version: 1,
                summary: "Server returns 429 without Retry-After".to_owned(),
                goal: "Stop reconnect thundering herd".to_owned(),
                findings: vec![],
                contracts: vec![],
                assumptions: vec!["Client backs off after 429".to_owned()],
                files: vec!["api/auth-rate-limit.ts".to_owned()],
                tool_name: "antigravity".to_owned(),
                branch_name: Some("main".to_owned()),
                repo_identifier: None,
                head_commit: None,
                dirty_files: Vec::new(),
                local_session_ref: None,
                last_handoff_at: None,
                test_status: None,
                build_status: None,
                captured_at: Utc::now(),
                approved_at: Utc::now(),
            }],
            discussion_messages: vec![RoomMessage {
                id: MessageId::new(),
                room_id,
                seq: 1,
                sender_participant_id: None,
                kind: MessageKind::Chat,
                content: "Can both agents compare reconnect handling?".to_owned(),
                attachments: vec![],
                referenced_files: vec![],
                mentions: vec![],
                turn_run_id: None,
                reply_to_seq: None,
                turn_input_seq: None,
                decision_id: None,
                is_interrupted: false,
                abort_reason: None,
                created_at: Utc::now(),
            }],
            read_only: true,
            ..Default::default()
        };

        let prompt = build_turn_prompt(&req);
        assert!(prompt.contains("STRICTLY READ-ONLY"));
        assert!(prompt.contains("Check Redis lock contention next."));
        assert!(prompt.find("Latest Round Checkpoint") < prompt.find("Code State (L0)"));
        assert!(prompt.contains("api/auth-rate-limit.ts"));
        assert!(prompt.contains("Client backs off after 429"));
        assert!(prompt.contains("Can both agents compare reconnect handling?"));
    }

    #[test]
    fn materializes_images_and_adds_visual_paths_to_prompt()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let room_id = RoomId::new();
        let req = request_with_messages(vec![RoomMessage {
            id: MessageId::new(),
            room_id,
            seq: 7,
            sender_participant_id: None,
            kind: MessageKind::Chat,
            content: "See error dialog".to_owned(),
            attachments: vec![MessageAttachment {
                file_name: "../screenshot ü.png".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: "AQIDBA==".to_owned(),
                size_bytes: 4,
                width: Some(1280),
                height: Some(720),
            }],
            referenced_files: vec![],
            mentions: vec![],
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            created_at: Utc::now(),
        }]);

        let prepared = prepare_turn_prompt(&req, dir.path())?;
        assert_eq!(prepared.image_paths.len(), 1);
        assert_eq!(fs::read(&prepared.image_paths[0])?, vec![1, 2, 3, 4]);
        assert!(prepared.prompt.contains("visual input:"));
        assert!(prepared.prompt.contains("screenshot"));
        assert!(!prepared.prompt.contains("AQIDBA=="));

        // Ensure an earlier empty-base64 attachment never steals the materialized path of a later image.
        let mixed_req = request_with_messages(vec![
            RoomMessage {
                id: MessageId::new(),
                room_id,
                seq: 8,
                sender_participant_id: None,
                kind: MessageKind::Chat,
                content: "Metadata-only historical image".to_owned(),
                attachments: vec![MessageAttachment {
                    file_name: "old.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: String::new(),
                    size_bytes: 10,
                    width: Some(100),
                    height: Some(100),
                }],
                referenced_files: vec![],
                mentions: vec![],
                turn_run_id: None,
                reply_to_seq: None,
                turn_input_seq: None,
                decision_id: None,
                is_interrupted: false,
                abort_reason: None,
                created_at: Utc::now(),
            },
            RoomMessage {
                id: MessageId::new(),
                room_id,
                seq: 9,
                sender_participant_id: None,
                kind: MessageKind::Chat,
                content: "Fresh screenshot".to_owned(),
                attachments: vec![MessageAttachment {
                    file_name: "fresh.png".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: "AQIDBA==".to_owned(),
                    size_bytes: 4,
                    width: Some(200),
                    height: Some(200),
                }],
                referenced_files: vec![],
                mentions: vec![],
                turn_run_id: None,
                reply_to_seq: None,
                turn_input_seq: None,
                decision_id: None,
                is_interrupted: false,
                abort_reason: None,
                created_at: Utc::now(),
            },
        ]);
        let mixed = prepare_turn_prompt(&mixed_req, dir.path())?;
        assert_eq!(mixed.image_paths.len(), 1);
        assert!(mixed.prompt.contains(
            "[#8] Metadata-only historical image [attached images: old.png (image/png, 100x100)]"
        ));
        assert!(mixed.prompt.contains(
            "[#9] Fresh screenshot [attached images: fresh.png (image/png, 200x200; visual input: @"
        ));
        Ok(())
    }

    #[test]
    fn attachment_names_cannot_escape_or_hit_secret_file_guards() {
        assert_eq!(safe_attachment_name("../.env", "image/png"), "image.png");
        assert_eq!(
            safe_attachment_name("private.pem", "image/jpeg"),
            "image.jpg"
        );
        let long_png = format!("{}.png", "x".repeat(250));
        let truncated = safe_attachment_name(&long_png, "image/png");
        assert!(truncated.len() <= 180);
        assert!(
            Path::new(&truncated)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
        );
    }

    #[test]
    fn prompt_formats_image_metadata_without_raw_base64() {
        let room_id = RoomId::new();
        let req = request_with_messages(vec![RoomMessage {
            id: MessageId::new(),
            room_id,
            seq: 1,
            sender_participant_id: None,
            kind: MessageKind::Chat,
            content: "See error dialog".to_owned(),
            attachments: vec![MessageAttachment {
                file_name: "screenshot.png".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: "U0VDUkVUX0JBU0U2NF9QQVlMT0FE".to_owned(),
                size_bytes: 21,
                width: Some(1280),
                height: Some(720),
            }],
            referenced_files: vec![],
            mentions: vec![],
            turn_run_id: None,
            reply_to_seq: None,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            created_at: Utc::now(),
        }]);

        let prompt = build_turn_prompt(&req);
        assert!(prompt.contains("screenshot.png (image/png, 1280x720)"));
        assert!(!prompt.contains("U0VDUkVUX0JBU0U2NF9QQVlMT0FE"));
    }
}
