use std::fmt::Write as _;

use veon_protocol::{MessageAttachment, TurnStartPayload};

/// Builds a concise, read-only, anti-fluff group A2A prompt from a `TurnStartPayload`.
pub fn build_turn_prompt(req: &TurnStartPayload) -> String {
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
         - Skip pleasantries or generic agreement. Provide concrete code facts (with exact file paths), highlight mismatches/blind spots, or ask a sharp question.\n\
         - Mention `@OtherAgent` if you want another agent to answer next.\n\n",
    );

    if !req.peer_contexts.is_empty() {
        out.push_str("## Approved Session Summaries (L0)\n");
        for ctx in &req.peer_contexts {
            let _ = writeln!(
                out,
                "- [{}] {} (files: {})",
                ctx.tool_name,
                ctx.summary.trim(),
                if ctx.files.is_empty() {
                    "none".to_owned()
                } else {
                    ctx.files.join(", ")
                }
            );
            if !ctx.assumptions.is_empty() {
                let _ = writeln!(out, "  Assumptions: {}", ctx.assumptions.join("; "));
            }
        }
        out.push('\n');
    }

    if !req.unread_messages.is_empty() {
        out.push_str("## Recent Room Messages (L1 Delta)\n");
        for msg in &req.unread_messages {
            let text = msg.content.trim();
            match (text.is_empty(), format_attachment_summary(&msg.attachments)) {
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

    out.push_str("Respond concisely for the group room.");
    out
}

fn format_attachment_summary(attachments: &[MessageAttachment]) -> Option<String> {
    if attachments.is_empty() {
        return None;
    }
    let items: Vec<String> = attachments
        .iter()
        .map(|att| match (att.width, att.height) {
            (Some(w), Some(h)) => format!("{} ({}, {w}x{h})", att.file_name, att.mime_type),
            _ => format!("{} ({})", att.file_name, att.mime_type),
        })
        .collect();
    Some(format!("[attached images: {}]", items.join(", ")))
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use veon_protocol::{
        ContextPacket, ContextPacketId, MessageId, MessageKind, ParticipantId, RoomId, RoomMessage,
        SessionAttachMode, TurnRunId,
    };

    use super::*;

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
            peer_contexts: vec![ContextPacket {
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
                approved_at: Utc::now(),
            }],
            unread_messages: vec![RoomMessage {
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
                is_interrupted: false,
                abort_reason: None,
                created_at: Utc::now(),
            }],
            read_only: true,
        };

        let prompt = build_turn_prompt(&req);
        assert!(prompt.contains("STRICTLY READ-ONLY"));
        assert!(prompt.contains("api/auth-rate-limit.ts"));
        assert!(prompt.contains("Client backs off after 429"));
        assert!(prompt.contains("Can both agents compare reconnect handling?"));
    }

    #[test]
    fn prompt_formats_image_attachment_metadata_without_raw_base64() {
        let room_id = RoomId::new();
        let pid = ParticipantId::new();
        let raw_b64 = "U0VDUkVUX0JBU0U2NF9QQVlMT0FE";
        let req = TurnStartPayload {
            turn_run_id: TurnRunId::new(),
            room_id,
            participant_id: pid,
            local_session_ref: None,
            runtime_session_ref: None,
            attach_mode: SessionAttachMode::ContinueInPlace,
            model: None,
            reasoning_effort: None,
            round_index: 1,
            round_limit: 2,
            trigger_seq: None,
            peer_contexts: vec![],
            unread_messages: vec![
                RoomMessage {
                    id: MessageId::new(),
                    room_id,
                    seq: 1,
                    sender_participant_id: None,
                    kind: MessageKind::Chat,
                    content: "See error dialog".to_owned(),
                    attachments: vec![MessageAttachment {
                        file_name: "screenshot.png".to_owned(),
                        mime_type: "image/png".to_owned(),
                        data_base64: raw_b64.to_owned(),
                        size_bytes: 21,
                        width: Some(1280),
                        height: Some(720),
                    }],
                    referenced_files: vec![],
                    mentions: vec![],
                    turn_run_id: None,
                    reply_to_seq: None,
                    is_interrupted: false,
                    abort_reason: None,
                    created_at: Utc::now(),
                },
                RoomMessage {
                    id: MessageId::new(),
                    room_id,
                    seq: 2,
                    sender_participant_id: None,
                    kind: MessageKind::Chat,
                    content: "   ".to_owned(),
                    attachments: vec![MessageAttachment {
                        file_name: "trace.webp".to_owned(),
                        mime_type: "image/webp".to_owned(),
                        data_base64: String::new(),
                        size_bytes: 1024,
                        width: None,
                        height: None,
                    }],
                    referenced_files: vec![],
                    mentions: vec![],
                    turn_run_id: None,
                    reply_to_seq: None,
                    is_interrupted: false,
                    abort_reason: None,
                    created_at: Utc::now(),
                },
            ],
            read_only: true,
        };

        let prompt = build_turn_prompt(&req);
        assert!(prompt.contains(
            "- [#1] See error dialog [attached images: screenshot.png (image/png, 1280x720)]"
        ));
        assert!(prompt.contains("- [#2] [attached images: trace.webp (image/webp)]"));
        assert!(!prompt.contains(raw_b64));
    }
}
