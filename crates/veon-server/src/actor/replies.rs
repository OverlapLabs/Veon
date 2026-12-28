use std::collections::HashSet;
use veon_protocol::{MessageKind, ParticipantId, RoomMessage, RoomReplyInbox};

// The append-only log is authoritative, including replies made on another
// device. No page cursor or Agent round boundary changes a person's inbox.
pub(super) fn inbox(messages: &[RoomMessage], member: ParticipantId) -> RoomReplyInbox {
    let mut answered = HashSet::new();
    let mut pending = Vec::new();
    for message in messages.iter().rev() {
        if message.kind != MessageKind::Chat || message.is_interrupted {
            continue;
        }
        if message.sender_participant_id == Some(member) {
            if let Some(seq) = message.reply_to_seq {
                answered.insert(seq);
            }
        } else if message.mentions.contains(&member) && !answered.contains(&message.seq) {
            pending.push(text_only(message));
        }
    }
    RoomReplyInbox {
        participant_id: member,
        through_seq: messages.last().map_or(0, |m| m.seq),
        pending,
    }
}

// Never duplicate attachment bytes or turn records in metadata-only subscriptions.
fn text_only(message: &RoomMessage) -> RoomMessage {
    RoomMessage {
        id: message.id,
        room_id: message.room_id,
        seq: message.seq,
        sender_participant_id: message.sender_participant_id,
        kind: message.kind,
        content: message.content.clone(),
        attachments: Vec::new(),
        referenced_files: Vec::new(),
        mentions: message.mentions.clone(),
        turn_run_id: message.turn_run_id,
        reply_to_seq: message.reply_to_seq,
        turn_input_seq: None,
        decision_id: None,
        is_interrupted: false,
        abort_reason: None,
        turn_context: None,
        created_at: message.created_at,
    }
}
