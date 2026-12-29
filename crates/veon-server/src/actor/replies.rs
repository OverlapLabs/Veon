use std::collections::{BTreeMap, HashSet};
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
        quoted: sources(messages, &pending),
        pending,
    }
}

// A paired check may target a previous page, even after both agents have read it.
pub(super) fn turn_sources(
    messages: &[RoomMessage],
    delta: &[RoomMessage],
    check: Option<i64>,
) -> Vec<RoomMessage> {
    let mut quoted = sources(messages, delta);
    if let Some(seq) = check
        && !quoted.iter().chain(delta).any(|m| m.seq == seq)
        && let Some(source) = messages.iter().find(|m| {
            m.seq == seq
                && !m.is_interrupted
                && matches!(m.kind, MessageKind::Chat | MessageKind::OpeningCard)
        })
    {
        quoted.push(text_only(source));
    }
    quoted
}

// Resolve explicit human quotes against this room only. An Agent's automatic
// trigger link is a display anchor, not permission to replay its earlier input.
pub(super) fn sources(messages: &[RoomMessage], delta: &[RoomMessage]) -> Vec<RoomMessage> {
    let present: HashSet<_> = delta.iter().map(|m| m.seq).collect();
    let mut sources = BTreeMap::new();
    for message in delta {
        let mut current = message;
        while let Some(seq) = human_quote(current) {
            if present.contains(&seq) || sources.contains_key(&seq) {
                break;
            }
            let Ok(index) = messages.binary_search_by_key(&seq, |m| m.seq) else {
                break;
            };
            let source = &messages[index];
            if source.room_id != current.room_id
                || !matches!(source.kind, MessageKind::Chat | MessageKind::OpeningCard)
                || source.is_interrupted
            {
                break;
            }
            sources.insert(seq, text_only(source));
            if !is_transfer(source) {
                break;
            }
            current = source;
        }
    }
    sources.into_values().collect()
}

fn human_quote(message: &RoomMessage) -> Option<i64> {
    message.reply_to_seq.filter(|&seq| {
        message.kind == MessageKind::Chat
            && message.sender_participant_id.is_some()
            && message.turn_run_id.is_none()
            && !message.is_interrupted
            && seq < message.seq
    })
}

fn is_transfer(message: &RoomMessage) -> bool {
    message.mentions.len() == 1
        && human_quote(message).is_some_and(|seq| {
            message
                .content
                .trim()
                .ends_with(&format!(" 请协助确认消息 #{seq} 中的问题。"))
        })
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

#[cfg(test)]
mod tests {
    use super::*;
    use veon_protocol::{MessageId, RoomId, TurnRunId};

    fn line(room_id: RoomId, seq: i64, reply_to_seq: Option<i64>, content: &str) -> RoomMessage {
        RoomMessage {
            id: MessageId::new(),
            room_id,
            seq,
            sender_participant_id: Some(ParticipantId::new()),
            kind: MessageKind::Chat,
            content: content.into(),
            attachments: vec![],
            referenced_files: vec!["example.rs".into()],
            mentions: vec![ParticipantId::new()],
            turn_run_id: None,
            reply_to_seq,
            turn_input_seq: None,
            decision_id: None,
            is_interrupted: false,
            abort_reason: None,
            turn_context: None,
            created_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn an_opening_question_can_be_quoted_across_page_boundaries() {
        let room = RoomId::new();
        let mut log = [
            line(room, 1, None, "Original question"),
            line(room, 2, Some(1), "Reply"),
        ];
        log[0].kind = MessageKind::OpeningCard;
        let quoted = sources(&log, &log[1..]);
        assert_eq!(quoted.len(), 1);
        assert_eq!(quoted[0].kind, MessageKind::OpeningCard);
        assert_eq!(quoted[0].referenced_files, Vec::<String>::new());
        log[0].kind = MessageKind::ContextCard;
        assert_eq!(sources(&log, &log[1..]), Vec::<RoomMessage>::new());
    }

    #[test]
    fn a_short_answer_keeps_only_the_transfer_chain_and_original_question() {
        let room = RoomId::new();
        let mut log = [
            line(room, 1, None, "Start"),
            line(room, 2, Some(1), "Return null?"),
            line(room, 3, Some(2), "@Lin 请协助确认消息 #2 中的问题。"),
            line(room, 4, Some(3), "Yes."),
        ];
        log[1].turn_run_id = Some(TurnRunId::new());
        let quoted = sources(&log, &log[3..]);
        assert_eq!(quoted.iter().map(|m| m.seq).collect::<Vec<_>>(), [2, 3]);
        assert!(quoted.iter().all(|m| m.referenced_files.is_empty()));
        assert_eq!(sources(&log, &log[2..]).len(), 1);
        assert_eq!(sources(&log, &log[1..]).len(), 0);
        assert_eq!(inbox(&log, log[2].mentions[0]).quoted, quoted[..1]);
        log[1].is_interrupted = true;
        assert_eq!(sources(&log, &log[2..]).len(), 0);
        log[1].is_interrupted = false;
        log[1].room_id = RoomId::new();
        assert_eq!(sources(&log, &log[2..]).len(), 0);
    }
}
