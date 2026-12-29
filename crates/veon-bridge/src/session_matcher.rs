use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use veon_protocol::{AdapterKind, CallOpeningBrief};

use crate::session::DiscoveredSession;

const WEIGHT_RECENCY: f32 = 0.45;
const WEIGHT_RELEVANCE: f32 = 0.30;
const WEIGHT_COLLAB: f32 = 0.15;
const WEIGHT_TOOL_PREF: f32 = 0.10;
pub const MIN_RECOMMEND_SCORE: f32 = 0.35;

#[derive(Debug, Clone, Default)]
pub struct SessionMatchInput {
    pub room_title: String,
    pub brief: Option<CallOpeningBrief>,
    pub peer_workspaces: Vec<PathBuf>,
    pub preferred_adapter: Option<AdapterKind>,
    pub cached_goals: HashMap<(AdapterKind, String), String>,
    pub now: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScoredSession {
    pub session: DiscoveredSession,
    pub score: f32,
    pub relevant: bool,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionMatchResult {
    pub recommended: Option<ScoredSession>,
    pub candidates: Vec<ScoredSession>,
}

/// Purely local, deterministic session matcher for incoming Veon Calls.
/// Never sends candidate lists or metadata off-device.
pub fn match_sessions_for_call(
    sessions: &[DiscoveredSession],
    input: &SessionMatchInput,
) -> SessionMatchResult {
    let now = input.now.unwrap_or_else(Utc::now);
    let query_tokens = build_query_tokens(input);

    let mut scored: Vec<ScoredSession> = sessions
        .iter()
        .map(|session| score_one(session, input, &query_tokens, now))
        .collect();

    scored.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.session.updated_at.cmp(&a.session.updated_at))
    });

    let recommended = scored
        .first()
        .filter(|top| top.relevant && top.score >= MIN_RECOMMEND_SCORE)
        .filter(|top| {
            scored
                .get(1)
                .is_none_or(|other| top.score - other.score >= 0.05)
        })
        .cloned();

    SessionMatchResult {
        recommended,
        candidates: scored,
    }
}

fn score_one(
    session: &DiscoveredSession,
    input: &SessionMatchInput,
    query_tokens: &HashSet<String>,
    now: DateTime<Utc>,
) -> ScoredSession {
    let recency = recency_score(session.updated_at, now);
    let relevance = relevance_score(session, input, query_tokens);
    let collab = if session
        .workspace_path
        .as_ref()
        .is_some_and(|ws| input.peer_workspaces.iter().any(|p| p == ws))
    {
        1.0
    } else {
        0.0
    };
    let tool_pref = if input.preferred_adapter == Some(session.adapter_kind) {
        1.0
    } else {
        0.0
    };

    let total = recency * WEIGHT_RECENCY
        + relevance * WEIGHT_RELEVANCE
        + collab * WEIGHT_COLLAB
        + tool_pref * WEIGHT_TOOL_PREF;

    let mut reasons = Vec::new();
    if recency >= 0.9 {
        reasons.push("刚刚活跃".to_owned());
    } else if recency >= 0.5 {
        reasons.push("1 小时内活跃".to_owned());
    }
    if relevance >= 0.25 {
        reasons.push("主题相关".to_owned());
    }
    if collab > 0.0 {
        reasons.push("常用协作仓库".to_owned());
    }

    ScoredSession {
        session: session.clone(),
        score: total,
        relevant: relevance >= 0.25,
        reasons,
    }
}

/// The first/most recent session is not evidence of who invoked the tool.
/// A supplied ID takes precedence and must not silently fall back to a directory match.
pub fn sender_session<'a>(
    sessions: &'a [DiscoveredSession],
    id: Option<&str>,
    cwd: Option<&std::path::Path>,
) -> Option<&'a DiscoveredSession> {
    let mut matches = sessions
        .iter()
        .filter(|s| match id.filter(|v| !v.trim().is_empty()) {
            Some(id) => s.session_id == id,
            None => cwd.is_some_and(|p| s.workspace_path.as_deref() == Some(p)),
        });
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}

#[allow(clippy::cast_precision_loss)]
fn recency_score(updated_at: DateTime<Utc>, now: DateTime<Utc>) -> f32 {
    let mins = (now - updated_at).num_minutes().max(0);
    if mins <= 15 {
        1.0
    } else if mins <= 60 {
        let ratio = (mins - 15) as f32 / 45.0;
        1.0 - ratio * 0.5
    } else if mins <= 24 * 60 {
        let ratio = (mins - 60) as f32 / (23.0 * 60.0);
        0.5 - ratio * 0.35
    } else {
        0.0
    }
}

#[allow(clippy::cast_precision_loss)]
fn relevance_score(
    session: &DiscoveredSession,
    input: &SessionMatchInput,
    query_tokens: &HashSet<String>,
) -> f32 {
    if query_tokens.is_empty() {
        return 0.0;
    }
    let mut hay = String::new();
    if let Some(name) = &session.name {
        hay.push_str(name);
        hay.push(' ');
    }
    hay.push_str(&session.title);
    hay.push(' ');
    if let Some(branch) = &session.git_branch {
        hay.push_str(branch);
        hay.push(' ');
    }
    if let Some(leaf) = session
        .workspace_path
        .as_ref()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
    {
        hay.push_str(leaf);
        hay.push(' ');
    }
    if let Some(goal) = input
        .cached_goals
        .get(&(session.adapter_kind, session.session_id.clone()))
    {
        hay.push_str(goal);
    }

    let hay_tokens = tokenize(&hay);
    if hay_tokens.is_empty() {
        return 0.0;
    }
    let hits = query_tokens.intersection(&hay_tokens).count();
    let denom = query_tokens.len().clamp(1, 8) as f32;
    (hits as f32 / denom).min(1.0)
}

fn build_query_tokens(input: &SessionMatchInput) -> HashSet<String> {
    let mut text = input.room_title.clone();
    if let Some(brief) = &input.brief {
        text.push(' ');
        text.push_str(&brief.question);
        for item in &brief.evidence {
            text.push(' ');
            text.push_str(item);
        }
        for item in &brief.ask {
            text.push(' ');
            text.push_str(item);
        }
    }
    tokenize(&text)
}

/// Extracts lowercase ASCII words (>= 2 chars) and 2-char CJK bigrams for fast cross-lingual matching.
fn tokenize(text: &str) -> HashSet<String> {
    let mut tokens = HashSet::new();
    let mut ascii_word = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_word.push(ch.to_ascii_lowercase());
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_word, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_word, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_word, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens
}

fn flush_ascii(word: &mut String, out: &mut HashSet<String>) {
    if word.len() >= 2 {
        out.insert(std::mem::take(word));
    } else {
        word.clear();
    }
}

fn flush_cjk(run: &mut Vec<char>, out: &mut HashSet<String>) {
    if run.len() >= 2 {
        for pair in run.windows(2) {
            out.insert(pair.iter().collect());
        }
    }
    run.clear();
}

const fn is_cjk(ch: char) -> bool {
    matches!(ch as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;
    use veon_protocol::{AdapterCapabilityMode, SessionAttachMode};

    use crate::session::SessionSurface;

    fn fake_session(
        id: &str,
        title: &str,
        branch: &str,
        workspace: &str,
        adapter: AdapterKind,
        updated_at: DateTime<Utc>,
    ) -> DiscoveredSession {
        DiscoveredSession {
            adapter_kind: adapter,
            capability_mode: AdapterCapabilityMode::Active,
            surface: SessionSurface::Cli,
            session_id: id.to_owned(),
            name: Some(title.to_owned()),
            title: title.to_owned(),
            preview: String::new(),
            workspace_path: Some(PathBuf::from(workspace)),
            git_branch: Some(branch.to_owned()),
            model: None,
            updated_at,
            active_writer_detected: false,
            supported_attach_modes: vec![SessionAttachMode::ContinueInPlace],
            recommended_attach_mode: SessionAttachMode::ContinueInPlace,
            refresh_mechanisms: Vec::new(),
        }
    }

    #[test]
    fn ranks_active_and_topically_relevant_session_first() {
        let now = Utc::now();
        let old_auth = fake_session(
            "s-auth",
            "修复登录态过期",
            "fix/auth-token",
            "/repo/auth",
            AdapterKind::Codex,
            now - Duration::hours(10),
        );
        let active_pager = fake_session(
            "s-pager",
            "客户端列表末页停止条件",
            "feat/feed-pagination",
            "/repo/mobile-app",
            AdapterKind::ClaudeCode,
            now - Duration::minutes(3),
        );
        let res = match_sessions_for_call(
            &[old_auth, active_pager],
            &SessionMatchInput {
                room_title: "列表末页返回值对齐".to_owned(),
                brief: Some(CallOpeningBrief {
                    question: "后端末页返回空串，客户端列表只在 null 停止吗？".to_owned(),
                    evidence: vec!["feed.rs".to_owned()],
                    ask: Vec::new(),
                }),
                peer_workspaces: vec![PathBuf::from("/repo/mobile-app")],
                preferred_adapter: Some(AdapterKind::ClaudeCode),
                cached_goals: HashMap::new(),
                now: Some(now),
            },
        );
        let top = res.recommended.as_ref();
        assert!(top.is_some());
        assert_eq!(top.map(|s| s.session.session_id.as_str()), Some("s-pager"));
    }

    #[test]
    fn recency_alone_cannot_authorize_an_unrelated_session() {
        let now = Utc::now();
        let s = fake_session(
            "s",
            "payment",
            "billing",
            "/repo/mobile",
            AdapterKind::Codex,
            now,
        );
        let input = SessionMatchInput {
            room_title: "pagination".into(),
            peer_workspaces: vec!["/repo/mobile".into()],
            preferred_adapter: Some(AdapterKind::Codex),
            now: Some(now),
            ..Default::default()
        };
        let result = match_sessions_for_call(&[s], &input);
        assert!(result.recommended.is_none());
        assert_eq!(result.candidates.len(), 1);
    }

    #[test]
    fn ambiguous_sessions_and_unknown_ids_never_bind_silently() {
        let now = Utc::now();
        let sessions = ["a", "b"].map(|id| {
            fake_session(
                id,
                "pagination",
                "feat/pagination",
                "/repo/mobile",
                AdapterKind::Codex,
                now,
            )
        });
        let cwd = Some(std::path::Path::new("/repo/mobile"));
        assert!(sender_session(&sessions, None, cwd).is_none());
        assert!(sender_session(&sessions[..1], Some("missing"), cwd).is_none());
        assert!(sender_session(&sessions, None, None).is_none());
        assert_eq!(
            sender_session(&sessions, Some("b"), cwd).map(|s| s.session_id.as_str()),
            Some("b")
        );
        let result = match_sessions_for_call(
            &sessions,
            &SessionMatchInput {
                room_title: "pagination".into(),
                now: Some(now),
                ..Default::default()
            },
        );
        assert!(result.recommended.is_none());
    }

    #[test]
    fn returns_no_recommendation_when_all_sessions_are_stale_and_unrelated() {
        let now = Utc::now();
        let stale = fake_session(
            "s-old",
            "unrelated marketing landing page",
            "docs/readme",
            "/repo/web",
            AdapterKind::Codex,
            now - Duration::days(3),
        );
        let res = match_sessions_for_call(
            &[stale],
            &SessionMatchInput {
                room_title: "数据库连接池超时".to_owned(),
                brief: None,
                peer_workspaces: Vec::new(),
                preferred_adapter: None,
                cached_goals: HashMap::new(),
                now: Some(now),
            },
        );
        assert!(res.recommended.is_none());
        assert_eq!(res.candidates.len(), 1);
    }
}
