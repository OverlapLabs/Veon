use veon_protocol::{ParticipantId, ParticipantStatus, ParticipantSummary};

/// Resolves `@DisplayName` mentions in message text to non-detached participant IDs.
///
/// Matching rules:
/// - Matches room participants case-insensitively by longest `display_name` first (supporting
///   spaces such as `@Claude Code`).
/// - Prefers `Live` participants over `Offline` participants if duplicate display names exist,
///   and ignores `Detached` participants.
/// - Requires non-identifier boundaries around `@` and after the matched name so email addresses
///   like `dev@codex.io` or prefixes like `@Codex2` do not false-match `@Codex`.
/// - Preserves textual order of first appearance and deduplicates results.
pub(crate) fn resolve_participant_mentions(
    content: &str,
    participants: &[ParticipantSummary],
) -> Vec<ParticipantId> {
    let mut candidates: Vec<(&str, ParticipantId, bool)> = participants
        .iter()
        .filter(|p| p.status != ParticipantStatus::Detached)
        .filter_map(|p| {
            let trimmed = p.display_name.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some((trimmed, p.id, p.status == ParticipantStatus::Live))
            }
        })
        .collect();

    if candidates.is_empty() || !content.contains('@') {
        return Vec::new();
    }

    // Longest display name first; prefer live agents on ties.
    candidates.sort_by(|a, b| {
        b.0.chars()
            .count()
            .cmp(&a.0.chars().count())
            .then_with(|| b.2.cmp(&a.2))
    });

    let mut resolved = Vec::new();
    let mut prev_char: Option<char> = None;

    for (idx, ch) in content.char_indices() {
        if ch == '@' && is_valid_mention_prefix(prev_char) {
            let after_at = &content[idx + ch.len_utf8()..];
            for &(name, id, _) in &candidates {
                if let Some(rest) = strip_prefix_case_insensitive(after_at, name)
                    && is_valid_mention_suffix(rest)
                {
                    if !resolved.contains(&id) {
                        resolved.push(id);
                    }
                    break;
                }
            }
        }
        prev_char = Some(ch);
    }

    resolved
}

pub(crate) fn merge_mentions(
    content: &str,
    provided: Vec<ParticipantId>,
    participants: &[ParticipantSummary],
) -> Vec<ParticipantId> {
    let mut resolved = resolve_participant_mentions(content, participants);
    for id in provided {
        if !resolved.contains(&id) {
            resolved.push(id);
        }
    }
    resolved
}

fn is_valid_mention_prefix(prev: Option<char>) -> bool {
    match prev {
        None => true,
        Some(ch) => !(ch.is_ascii_alphanumeric() || ch == '_'),
    }
}

fn is_valid_mention_suffix(rest: &str) -> bool {
    match rest.chars().next() {
        None => true,
        Some(ch) => !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-')),
    }
}

fn strip_prefix_case_insensitive<'a>(haystack: &'a str, needle: &str) -> Option<&'a str> {
    let mut hay_chars = haystack.char_indices().peekable();
    for needle_ch in needle.chars() {
        for needle_lower in needle_ch.to_lowercase() {
            let (_, hay_ch) = hay_chars.next()?;
            let mut hay_lower = hay_ch.to_lowercase();
            if hay_lower.next() != Some(needle_lower) || hay_lower.next().is_some() {
                return None;
            }
        }
    }
    let next_byte = hay_chars.peek().map_or(haystack.len(), |&(idx, _)| idx);
    Some(&haystack[next_byte..])
}

#[cfg(test)]
mod tests {
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, DeviceId, ParticipantKind, RoomId, SessionAttachMode,
        UserId,
    };

    use super::*;

    fn agent(name: &str, status: ParticipantStatus) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id: RoomId::new(),
            kind: ParticipantKind::Agent,
            display_name: name.to_owned(),
            owner_user_id: UserId::new(),
            device_id: Some(DeviceId::new()),
            adapter_kind: Some(AdapterKind::Codex),
            capability_mode: Some(AdapterCapabilityMode::Active),
            attach_mode: Some(SessionAttachMode::ContinueInPlace),
            local_session_ref: None,
            role_tag: None,
            model: None,
            reasoning_effort: None,
            status,
            has_approved_context: true,
        }
    }

    #[test]
    fn resolves_longest_match_case_insensitively_in_appearance_order() {
        let claude = agent("Claude", ParticipantStatus::Live);
        let claude_code = agent("Claude Code", ParticipantStatus::Live);
        let codex = agent("Codex", ParticipantStatus::Live);
        let participants = vec![claude.clone(), claude_code.clone(), codex.clone()];

        let mentions = resolve_participant_mentions(
            "Hey @claude code, check with @CODEX and confirm with @Claude Code.",
            &participants,
        );
        assert_eq!(mentions, vec![claude_code.id, codex.id]);
    }

    #[test]
    fn ignores_emails_prefixes_and_detached_agents_while_supporting_cjk_neighbors() {
        let detached_codex = agent("Codex", ParticipantStatus::Detached);
        let live_codex = agent("Codex", ParticipantStatus::Live);
        let agy = agent("Antigravity", ParticipantStatus::Live);
        let participants = vec![detached_codex, live_codex.clone(), agy.clone()];

        let mentions = resolve_participant_mentions(
            "Ignore dev@Codex.io and @Codex2, but ask @Codex请看 and (@Antigravity).",
            &participants,
        );
        assert_eq!(mentions, vec![live_codex.id, agy.id]);
    }

    #[test]
    fn resolves_human_and_agent_mentions_in_textual_order() {
        let lin = human("Lin", ParticipantStatus::Live);
        let codex = agent("Codex", ParticipantStatus::Live);
        let zhou = human("Zhou", ParticipantStatus::Offline);
        let participants = vec![lin, codex.clone(), zhou.clone()];

        let mentions = resolve_participant_mentions(
            "@Zhou can you confirm this? @Codex please compare the two options.",
            &participants,
        );
        assert_eq!(mentions, vec![zhou.id, codex.id]);
    }

    fn human(name: &str, status: ParticipantStatus) -> ParticipantSummary {
        ParticipantSummary {
            id: ParticipantId::new(),
            room_id: RoomId::new(),
            kind: ParticipantKind::Human,
            display_name: name.to_owned(),
            owner_user_id: UserId::new(),
            device_id: None,
            adapter_kind: None,
            capability_mode: None,
            attach_mode: None,
            local_session_ref: None,
            role_tag: None,
            model: None,
            reasoning_effort: None,
            status,
            has_approved_context: false,
        }
    }
}
