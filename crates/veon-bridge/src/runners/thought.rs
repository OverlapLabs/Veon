use crate::adapter::LocalTurnEvent;
use crate::runners::process::ParsedStreamState;
use crate::scrubber::scrub_outbound_text;

const MAX_THOUGHT_SUMMARY_CHARS: usize = 120;
const THOUGHT_FLUSH_MIN_BYTES: usize = 48;

/// Normalizes and scrubs a thinking/reasoning snippet into a concise one-line status update.
pub(crate) fn summarize_thought_text(raw: &str) -> Option<String> {
    let scrubbed = scrub_outbound_text(raw).redacted_text;
    let last_meaningful = scrubbed
        .lines()
        .rev()
        .map(|line| {
            line.trim()
                .trim_start_matches(['#', '-', '*', '>', ' '])
                .replace("**", "")
        })
        .find(|line| !line.trim().is_empty())?;
    let collapsed = last_meaningful
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let truncated = if collapsed.chars().count() > MAX_THOUGHT_SUMMARY_CHARS {
        let head: String = collapsed.chars().take(MAX_THOUGHT_SUMMARY_CHARS).collect();
        format!("{head}…")
    } else {
        collapsed
    };
    Some(format!("思考：{truncated}"))
}

/// Buffers streamed thought deltas and flushes on newline, sentence punctuation, or >= 48 bytes.
pub(crate) fn push_thought_delta(state: &mut ParsedStreamState, delta: &str) -> Option<String> {
    if delta.is_empty() {
        return None;
    }
    state.thought_buffer.push_str(delta);
    let should_emit = delta.contains('\n')
        || delta.trim_end().ends_with(['.', '。', '!', '?', '；', ';'])
        || state
            .thought_buffer
            .len()
            .saturating_sub(state.thought_emitted_len)
            >= THOUGHT_FLUSH_MIN_BYTES;
    if !state.has_unemitted_thought() || !should_emit {
        return None;
    }
    let status = summarize_thought_text(&state.thought_buffer)?;
    state.thought_emitted_len = state.thought_buffer.len();
    Some(status)
}

/// Flushes any unemitted buffered thought text and clears the thought buffer.
pub(crate) fn flush_thought_buffer(state: &mut ParsedStreamState) -> Option<String> {
    let status = state
        .has_unemitted_thought()
        .then(|| summarize_thought_text(&state.thought_buffer))
        .flatten();
    state.thought_buffer.clear();
    state.thought_emitted_len = 0;
    status
}

/// Scrubs outbound streamed text and status payloads before forwarding to the event channel.
pub(crate) fn scrub_turn_event(event: LocalTurnEvent) -> LocalTurnEvent {
    match event {
        LocalTurnEvent::Delta { text } => LocalTurnEvent::Delta {
            text: scrub_outbound_text(&text).redacted_text,
        },
        LocalTurnEvent::Status {
            status_text,
            active_file,
        } => LocalTurnEvent::Status {
            status_text: scrub_outbound_text(&status_text).redacted_text,
            active_file,
        },
        other => other,
    }
}
