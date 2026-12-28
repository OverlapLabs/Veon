use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension};

use crate::discovery::{parse_flexible_timestamp, truncate_preview};
use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::extractor_parse::{
    extract_bullet_points, extract_questions, extract_safe_files, extract_workspace_from_uris,
};
use crate::git_state::{capture_workspace_git_state, detect_git_branch};
use crate::l0_summary::L0SummarySource;
use crate::scrubber::{SecretFinding, scrub_outbound_text};

const MAX_FINDINGS: usize = 5;
const MAX_QUESTIONS: usize = 3;

struct RawAntigravitySession {
    title: String,
    preview: String,
    workspace_path: Option<PathBuf>,
    updated_at: Option<chrono::DateTime<Utc>>,
    recent_user_chunks: Vec<String>,
    recent_agent_chunks: Vec<String>,
}

/// Extracts a concise, scrubbed L0 context draft from an Antigravity GUI or CLI conversation.
///
/// Reads local SQLite metadata (`conversation_summaries` + head/tail `conversations_fts` chunks)
/// strictly read-only, filters referenced files through `ReadOnlySandboxPolicy`, and scrubs all
/// outbound text for secrets before returning the draft for human review.
pub fn extract_antigravity_l0(
    home_dir: &Path,
    session_id: &str,
) -> Result<ContextPacketDraft, BridgeError> {
    let raw = load_raw_antigravity(home_dir, session_id)?;
    Ok(build_l0_draft(session_id, &raw))
}

/// Extracts a deterministic Antigravity draft plus scrubbed head+tail conversation excerpts
/// for optional isolated `agy` self-summarization.
pub(crate) fn extract_antigravity_draft_and_excerpts(
    home_dir: &Path,
    session_id: &str,
) -> Result<
    (
        ContextPacketDraft,
        Option<PathBuf>,
        String,
        Vec<SecretFinding>,
    ),
    BridgeError,
> {
    let raw = load_raw_antigravity(home_dir, session_id)?;
    let draft = build_l0_draft(session_id, &raw);
    let mut redactions = Vec::new();
    let mut sections = Vec::new();
    let max_turns = raw
        .recent_user_chunks
        .len()
        .max(raw.recent_agent_chunks.len());
    for i in 0..max_turns {
        if let Some(u) = raw.recent_user_chunks.get(i) {
            let r = scrub_outbound_text(&truncate_preview(u, 700));
            redactions.extend(r.findings);
            sections.push(format!("User: {}", r.redacted_text));
        }
        if let Some(a) = raw.recent_agent_chunks.get(i) {
            let r = scrub_outbound_text(&truncate_preview(a, 900));
            redactions.extend(r.findings);
            sections.push(format!("Agent: {}", r.redacted_text));
        }
    }
    if sections.is_empty() && !raw.preview.trim().is_empty() {
        let r = scrub_outbound_text(&truncate_preview(&raw.preview, 700));
        redactions.extend(r.findings);
        sections.push(r.redacted_text);
    }
    let excerpts = truncate_preview(&sections.join("\n\n"), 6000);
    Ok((draft, raw.workspace_path, excerpts, redactions))
}

fn load_raw_antigravity(
    home_dir: &Path,
    session_id: &str,
) -> Result<RawAntigravitySession, BridgeError> {
    let candidates = [
        home_dir
            .join(".gemini")
            .join("antigravity")
            .join("conversation_summaries.db"),
        home_dir
            .join(".gemini")
            .join("antigravity-cli")
            .join("conversation_summaries.db"),
    ];

    for db_path in candidates {
        if !db_path.exists() {
            continue;
        }
        if let Some(found) = load_raw_from_db(&db_path, session_id)? {
            return Ok(found);
        }
    }

    Err(BridgeError::SessionNotFound(format!(
        "antigravity session '{session_id}' not found"
    )))
}

fn load_raw_from_db(
    db_path: &Path,
    session_id: &str,
) -> Result<Option<RawAntigravitySession>, BridgeError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| BridgeError::Internal(format!("open antigravity db failed: {err}")))?;

    let summary_row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT COALESCE(title, ''), COALESCE(preview, ''), COALESCE(workspace_uris, '') \
             FROM conversation_summaries \
             WHERE conversation_id = ?1",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|err| BridgeError::Internal(format!("query antigravity summary failed: {err}")))?;

    let Some((title, preview, workspace_uris)) = summary_row else {
        return Ok(None);
    };

    let workspace_path = extract_workspace_from_uris(&workspace_uris);
    let updated_at = conn
        .query_row(
            "SELECT CAST(last_modified_time AS TEXT) \
             FROM conversation_summaries \
             WHERE conversation_id = ?1",
            [session_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
        .and_then(|raw| parse_flexible_timestamp(&raw));
    let (recent_user_chunks, recent_agent_chunks) = load_fts_chunks(&conn, session_id);

    Ok(Some(RawAntigravitySession {
        title,
        preview,
        workspace_path,
        updated_at,
        recent_user_chunks,
        recent_agent_chunks,
    }))
}

fn load_fts_chunks(conn: &Connection, session_id: &str) -> (Vec<String>, Vec<String>) {
    // Capture both earliest (initial goal/context) and latest (current state/conclusions) chunks.
    let mut by_index: Vec<(i64, String, String)> = Vec::new();
    for query in [
        "SELECT chunk_index, user_body, agent_body \
         FROM conversations_fts \
         WHERE conversation_id = ?1 \
         ORDER BY chunk_index ASC \
         LIMIT 2",
        "SELECT chunk_index, user_body, agent_body \
         FROM conversations_fts \
         WHERE conversation_id = ?1 \
         ORDER BY chunk_index DESC \
         LIMIT 6",
    ] {
        let Ok(mut stmt) = conn.prepare(query) else {
            continue;
        };
        if let Ok(rows) = stmt.query_map([session_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        }) {
            for (idx, u, a) in rows.flatten() {
                if !by_index.iter().any(|(existing, _, _)| *existing == idx) {
                    by_index.push((idx, u, a));
                }
            }
        }
    }
    by_index.sort_by_key(|(idx, _, _)| *idx);

    let mut users = Vec::new();
    let mut agents = Vec::new();
    for (_, u, a) in by_index {
        if !u.trim().is_empty() {
            users.push(u);
        }
        if !a.trim().is_empty() {
            agents.push(a);
        }
    }
    (users, agents)
}

fn build_l0_draft(session_id: &str, raw: &RawAntigravitySession) -> ContextPacketDraft {
    let mut redactions = Vec::new();
    let mut scrub_field = |text: &str| -> String {
        let report = scrub_outbound_text(text);
        redactions.extend(report.findings);
        report.redacted_text
    };

    let raw_goal = if !raw.title.trim().is_empty() {
        raw.title.trim().to_owned()
    } else if let Some(first_user) = raw.recent_user_chunks.first() {
        truncate_preview(first_user, 140)
    } else {
        truncate_preview(&raw.preview, 140)
    };
    let goal = scrub_field(&raw_goal);

    let findings_raw = extract_bullet_points(&raw.recent_agent_chunks, MAX_FINDINGS);
    let findings: Vec<String> = if findings_raw.is_empty() && !raw.preview.trim().is_empty() {
        vec![scrub_field(&truncate_preview(&raw.preview, 180))]
    } else {
        findings_raw.iter().map(|line| scrub_field(line)).collect()
    };

    let open_questions: Vec<String> = extract_questions(
        &raw.recent_user_chunks,
        &raw.recent_agent_chunks,
        MAX_QUESTIONS,
    )
    .iter()
    .map(|q| scrub_field(q))
    .collect();

    let combined_text = raw
        .recent_agent_chunks
        .iter()
        .chain(raw.recent_user_chunks.iter())
        .chain(std::iter::once(&raw.preview))
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");

    let files = extract_safe_files(&combined_text, raw.workspace_path.as_deref());
    let branch_name = raw.workspace_path.as_deref().and_then(detect_git_branch);

    let summary_source = if let Some(first_finding) = findings.first() {
        format!("{goal}. {first_finding}")
    } else {
        goal.clone()
    };
    let summary = truncate_preview(&summary_source, 260);

    let git_state = raw
        .workspace_path
        .as_deref()
        .map(capture_workspace_git_state)
        .unwrap_or_default();
    ContextPacketDraft {
        session_id: session_id.to_owned(),
        summary,
        goal,
        findings,
        contracts: Vec::new(),
        rejected_options: Vec::new(),
        open_questions,
        assumptions: Vec::new(),
        files,
        tool_name: "antigravity".to_owned(),
        branch_name: branch_name.or(git_state.branch_name),
        repo_identifier: git_state.repo_identifier,
        head_commit: git_state.head_commit,
        dirty_files: git_state.dirty_files,
        source_session_updated_at: raw.updated_at,
        summary_source: L0SummarySource::RuleBased,
        captured_at: Utc::now(),
        redactions,
    }
}
