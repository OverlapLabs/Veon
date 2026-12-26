use std::fmt::Write as _;

use veon_protocol::TurnStartPayload;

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
            let _ = writeln!(out, "- [#{}] {}", msg.seq, msg.content.trim());
        }
        out.push('\n');
    }

    out.push_str("Respond concisely for the group room.");
    out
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
                referenced_files: vec![],
                mentions: vec![],
                turn_run_id: None,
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
}
