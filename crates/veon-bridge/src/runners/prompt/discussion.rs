use std::fmt::Write as _;
use std::path::PathBuf;

use veon_protocol::TurnStartPayload;

use super::participant_label_map;
use crate::runners::prompt_attachments::format_attachment_summary;

pub(super) fn render_quoted_sources(out: &mut String, req: &TurnStartPayload) {
    if req.quoted_messages.is_empty() {
        return;
    }
    let labels = participant_label_map(req);
    out.push_str("## Earlier messages quoted by people (reference only)\n");
    out.push_str(
        "Match each ↪ #number to its source. A short answer applies to that question only.\n",
    );
    for msg in &req.quoted_messages {
        if msg.room_id != req.room_id
            || !matches!(
                msg.kind,
                veon_protocol::MessageKind::Chat | veon_protocol::MessageKind::OpeningCard
            )
            || msg.is_interrupted
        {
            continue;
        }
        let author = msg
            .sender_participant_id
            .and_then(|id| labels.get(&id))
            .map_or_else(String::new, |label| format!(" @{}", label.display_name));
        let reply = msg
            .reply_to_seq
            .map_or_else(String::new, |seq| format!(" ↪ #{seq}"));
        let _ = writeln!(
            out,
            "> [#{}{author}{reply}] {}",
            msg.seq,
            msg.content.trim().replace('\n', "\n> ")
        );
    }
    out.push('\n');
}

pub(super) fn render_discussion_delta(
    out: &mut String,
    req: &TurnStartPayload,
    image_paths: &[PathBuf],
) {
    if req.discussion_messages.is_empty() {
        return;
    }
    let labels = participant_label_map(req);
    out.push_str("## Recent Room Messages (L1 Delta)\n");
    let mut image_index = 0;
    for msg in &req.discussion_messages {
        if msg.kind == veon_protocol::MessageKind::ContextCard {
            continue;
        }
        let text = msg.content.trim();
        let summary = format_attachment_summary(&msg.attachments, image_paths, &mut image_index);
        let interrupted = if msg.is_interrupted {
            format!(
                " | INTERRUPTED ({}) — incomplete draft, do NOT treat as settled",
                abort_reason_label(msg.abort_reason)
            )
        } else {
            String::new()
        };
        let reply = msg
            .reply_to_seq
            .map_or_else(String::new, |seq| format!(" ↪ #{seq}"));
        let opening_tag = if msg.kind == veon_protocol::MessageKind::OpeningCard {
            " | OPENING BRIEF"
        } else {
            ""
        };
        let prefix = match msg
            .sender_participant_id
            .and_then(|id| labels.get(&id).copied())
        {
            Some(label) => {
                format!(
                    "[#{} @{}{opening_tag}{reply}{interrupted}]",
                    msg.seq, label.display_name
                )
            }
            None => format!("[#{}{opening_tag}{reply}{interrupted}]", msg.seq),
        };
        match (text.is_empty(), summary) {
            (false, Some(summary)) => {
                let _ = writeln!(out, "- {prefix} {text} {summary}");
            }
            (true, Some(summary)) => {
                let _ = writeln!(out, "- {prefix} {summary}");
            }
            (_, None) => {
                let _ = writeln!(out, "- {prefix} {text}");
            }
        }
    }
    out.push('\n');
}

const fn abort_reason_label(reason: Option<veon_protocol::TurnAbortReason>) -> &'static str {
    match reason {
        Some(veon_protocol::TurnAbortReason::ManualStop) => "stopped by human",
        Some(veon_protocol::TurnAbortReason::HumanInterrupt) => "interrupted by human",
        Some(veon_protocol::TurnAbortReason::LeaseExpired) => "timed out",
        Some(veon_protocol::TurnAbortReason::DeviceDisconnected) => "device disconnected",
        Some(veon_protocol::TurnAbortReason::PolicyBlocked) => "policy blocked",
        Some(veon_protocol::TurnAbortReason::BridgeError) => "bridge error",
        None => "interrupted",
    }
}
