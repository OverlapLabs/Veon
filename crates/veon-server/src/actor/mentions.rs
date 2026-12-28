use std::cmp::Reverse;

use veon_protocol::{ParticipantId, ParticipantStatus, ParticipantSummary};

/// Resolves `@DisplayName` mentions in message text to non-detached participant IDs.
///
/// Matching rules:
/// - Matches room participants case-insensitively by longest `display_name` first (supporting
///   spaces such as `@Claude Code`).
/// - Explicit IDs disambiguate duplicate names. Otherwise prefer live participants.
///   A detached selection must never be rerouted to another session with the same name.
/// - Requires non-identifier boundaries around `@` and after the matched name so email addresses
///   like `dev@codex.io` or prefixes like `@Codex2` do not false-match `@Codex`.
/// - Preserves textual order of first appearance and deduplicates results.
pub(crate) fn merge_mentions(
    content: &str,
    provided: Vec<ParticipantId>,
    participants: &[ParticipantSummary],
) -> Vec<ParticipantId> {
    if provided.is_empty() && !content.contains('@') {
        return Vec::new();
    }
    let mut candidates: Vec<_> = participants
        .iter()
        .filter(|p| !p.display_name.trim().is_empty())
        .filter(|p| p.status != ParticipantStatus::Detached || provided.contains(&p.id))
        .collect();
    candidates.sort_by_cached_key(|p| {
        (
            Reverse(p.display_name.trim().chars().count()),
            provided
                .iter()
                .position(|&id| id == p.id)
                .unwrap_or(usize::MAX),
            p.status != ParticipantStatus::Live,
        )
    });

    let mut resolved = Vec::new();
    let mut matched_until = 0;
    for idx in unquoted_mentions(content) {
        // A native conversation name may itself contain an @mention.
        if idx < matched_until || !is_valid_mention_prefix(content[..idx].chars().next_back()) {
            continue;
        }
        let after_at = &content[idx + 1..];
        for p in &candidates {
            if let Some(rest) = strip_prefix_case_insensitive(after_at, p.display_name.trim())
                && is_valid_mention_suffix(rest)
            {
                matched_until = content.len() - rest.len();
                if p.status != ParticipantStatus::Detached && !resolved.contains(&p.id) {
                    resolved.push(p.id);
                }
                break;
            }
        }
    }
    // Structured mentions can also be sent without an @label in the message.
    for id in provided {
        if !resolved.contains(&id)
            && participants
                .iter()
                .any(|p| p.id == id && p.status != ParticipantStatus::Detached)
        {
            resolved.push(id);
        }
    }
    resolved
}

/// Preserve byte positions in the original message. A Markdown quote is evidence,
/// not a new request to notify a member or start another agent turn.
fn unquoted_mentions(content: &str) -> impl Iterator<Item = usize> + '_ {
    let mut offset = 0;
    content.split_inclusive(['\r', '\n']).flat_map(move |line| {
        let start = offset;
        offset += line.len();
        let quoted = line.trim_start().starts_with('>');
        line.match_indices('@')
            .filter(move |_| !quoted)
            .map(move |(idx, _)| start + idx)
    })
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

        let mentions = merge_mentions(
            "Hey @claude code, check with @CODEX and confirm with @Claude Code.",
            vec![],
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

        let mentions = merge_mentions(
            "Ignore dev@Codex.io and @Codex2, but ask @Codex请看 and (@Antigravity).",
            vec![],
            &participants,
        );
        assert_eq!(mentions, vec![live_codex.id, agy.id]);
    }

    #[test]
    fn quoted_names_do_not_request_a_turn_or_an_answer() {
        let lin = human("Lin", ParticipantStatus::Live);
        let agent = agent("Codex", ParticipantStatus::Live);
        let participants = [lin.clone(), agent.clone()];
        let quote = "> @Lin 确定吗？\r\n  >> @Codex 旧会话里的问题";
        assert_eq!(merge_mentions(quote, vec![], &participants), vec![]);
        let new_question = format!("{quote}\n@Codex 这次还有问题吗？");
        assert_eq!(
            merge_mentions(&new_question, vec![], &participants),
            vec![agent.id]
        );
        assert_eq!(
            merge_mentions(quote, vec![lin.id], &participants),
            vec![lin.id]
        );
    }

    #[test]
    fn resolves_human_and_agent_mentions_in_textual_order() {
        let lin = human("Lin", ParticipantStatus::Live);
        let codex = agent("Codex", ParticipantStatus::Live);
        let zhou = human("Zhou", ParticipantStatus::Offline);
        let participants = vec![lin, codex.clone(), zhou.clone()];

        let mentions = merge_mentions(
            "@Zhou can you confirm this? @Codex please compare the two options.",
            vec![],
            &participants,
        );
        assert_eq!(mentions, vec![zhou.id, codex.id]);
    }

    #[test]
    fn explicit_selection_disambiguates_a_shared_name_in_textual_order() {
        let selected = agent("API 分页", ParticipantStatus::Offline);
        let live = agent("api 分页", ParticipantStatus::Live);
        let lin = human("Lin", ParticipantStatus::Live);
        let participants = [live.clone(), selected.clone(), lin.clone()];

        assert_eq!(
            merge_mentions("@API 分页 @Lin @api 分页", vec![selected.id], &participants),
            vec![selected.id, lin.id]
        );
        assert_eq!(
            merge_mentions("@API 分页", vec![], &participants),
            vec![live.id]
        );
    }

    #[test]
    fn a_label_containing_an_at_sign_is_one_mention() {
        let session = agent("修复 @Lin 的反馈", ParticipantStatus::Live);
        let lin = human("Lin", ParticipantStatus::Live);
        let participants = [session.clone(), lin.clone()];
        assert_eq!(
            merge_mentions("@修复 @Lin 的反馈", vec![session.id], &participants),
            vec![session.id]
        );
        assert_eq!(
            merge_mentions("@修复 @Lin 的反馈，请 @Lin 复核", vec![], &participants),
            vec![session.id, lin.id]
        );
    }

    #[test]
    fn stale_explicit_selection_does_not_wake_a_namesake() {
        let detached = agent("Codex", ParticipantStatus::Detached);
        let active = agent("Codex", ParticipantStatus::Live);
        let selected = agent("Claude", ParticipantStatus::Live);
        let participants = [active, detached.clone(), selected.clone()];
        assert_eq!(
            merge_mentions(
                "@Codex",
                vec![detached.id, ParticipantId::new(), selected.id, selected.id],
                &participants
            ),
            vec![selected.id]
        );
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
