use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use veon_protocol::{ContextPacket, ContextPacketId, ParticipantId, RoomId};

use crate::discovery::truncate_preview;
use crate::error::BridgeError;
use crate::extractor_parse::{
    extract_bullet_points, extract_questions, extract_safe_files, extract_workspace_from_uris,
};
use crate::git_state::detect_git_branch;
pub use crate::git_state::{
    ContextStalenessReport, GitCodeState, capture_workspace_git_state, inspect_context_staleness,
};
use crate::scrubber::{SecretFinding, scrub_outbound_text};
use crate::session::DiscoveredSession;

const MAX_FINDINGS: usize = 5;
const MAX_ASSUMPTIONS: usize = 3;

/// Editable L0 context draft extracted locally for 3-second human approval before joining a room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextPacketDraft {
    pub session_id: String,
    pub summary: String,
    pub goal: String,
    pub findings: Vec<String>,
    pub contracts: Vec<String>,
    #[serde(default)]
    pub rejected_options: Vec<String>,
    #[serde(default)]
    pub open_questions: Vec<String>,
    pub assumptions: Vec<String>,
    pub files: Vec<String>,
    pub tool_name: String,
    pub branch_name: Option<String>,
    #[serde(default)]
    pub repo_identifier: Option<String>,
    #[serde(default)]
    pub head_commit: Option<String>,
    #[serde(default)]
    pub dirty_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session_updated_at: Option<chrono::DateTime<Utc>>,
    #[serde(default)]
    pub captured_at: chrono::DateTime<Utc>,
    /// Any secret patterns automatically scrubbed while assembling this draft.
    pub redactions: Vec<SecretFinding>,
}

impl ContextPacketDraft {
    /// Converts a human-approved draft into a wire-ready L0 `ContextPacket`.
    pub fn into_approved_packet(
        self,
        room_id: RoomId,
        participant_id: ParticipantId,
        version: u32,
    ) -> ContextPacket {
        ContextPacket {
            id: ContextPacketId::new(),
            room_id,
            participant_id,
            version,
            summary: self.summary,
            goal: self.goal,
            findings: self.findings,
            contracts: self.contracts,
            rejected_options: self.rejected_options,
            open_questions: self.open_questions,
            assumptions: self.assumptions,
            files: self.files,
            tool_name: self.tool_name,
            branch_name: self.branch_name,
            repo_identifier: self.repo_identifier,
            head_commit: self.head_commit,
            dirty_files: self.dirty_files,
            local_session_ref: Some(self.session_id),
            source_session_updated_at: self.source_session_updated_at,
            last_handoff_at: None,
            test_status: None,
            build_status: None,
            captured_at: self.captured_at,
            approved_at: Utc::now(),
        }
    }
}

struct RawAntigravitySession {
    title: String,
    preview: String,
    workspace_path: Option<PathBuf>,
    recent_user_chunks: Vec<String>,
    recent_agent_chunks: Vec<String>,
}

/// Builds a scrubbed editable L0 draft from discovered session metadata (used by Codex / Claude).
pub fn draft_from_discovered_session(session: &DiscoveredSession) -> ContextPacketDraft {
    let mut redactions = Vec::new();
    let mut scrub = |text: &str| -> String {
        let report = scrub_outbound_text(text);
        redactions.extend(report.findings);
        report.redacted_text
    };

    let raw_goal = if session.title.trim().is_empty() {
        truncate_preview(&session.preview, 140)
    } else {
        session.title.trim().to_owned()
    };
    let goal = scrub(&raw_goal);
    let preview_clean = scrub(&truncate_preview(&session.preview, 220));
    let findings = if preview_clean.is_empty() || preview_clean == goal {
        Vec::new()
    } else {
        vec![preview_clean.clone()]
    };
    let combined = format!("{}\n{}", session.title, session.preview);
    let files = extract_safe_files(&combined, session.workspace_path.as_deref());
    let branch_name = session.git_branch.clone().or_else(|| {
        session
            .workspace_path
            .as_deref()
            .and_then(detect_git_branch)
    });
    let summary_src = if findings.is_empty() {
        goal.clone()
    } else {
        format!("{goal}. {preview_clean}")
    };
    let tool_name = match session.adapter_kind {
        veon_protocol::AdapterKind::ClaudeCode => "claude_code",
        veon_protocol::AdapterKind::Codex => "codex",
        veon_protocol::AdapterKind::Cursor => "cursor",
        veon_protocol::AdapterKind::Antigravity => "antigravity",
        veon_protocol::AdapterKind::OpenCode => "open_code",
        veon_protocol::AdapterKind::Custom => "custom",
    }
    .to_owned();

    let git_state = session
        .workspace_path
        .as_deref()
        .map(capture_workspace_git_state)
        .unwrap_or_default();
    ContextPacketDraft {
        session_id: session.session_id.clone(),
        summary: truncate_preview(&summary_src, 260),
        goal,
        findings,
        contracts: Vec::new(),
        rejected_options: Vec::new(),
        open_questions: Vec::new(),
        assumptions: Vec::new(),
        files,
        tool_name,
        branch_name: branch_name.or(git_state.branch_name),
        repo_identifier: git_state.repo_identifier,
        head_commit: git_state.head_commit,
        dirty_files: git_state.dirty_files,
        source_session_updated_at: Some(session.updated_at),
        captured_at: Utc::now(),
        redactions,
    }
}

/// Compares the approved L0 code state with the attached workspace without reading source files.
pub fn context_packet_is_stale(packet: &ContextPacket, workspace: &Path) -> bool {
    inspect_context_staleness(packet, workspace).is_stale
}

/// Extracts a concise, scrubbed L0 context draft from an Antigravity GUI or CLI conversation.
///
/// Reads local SQLite metadata (`conversation_summaries` + recent `conversations_fts` chunks)
/// strictly read-only, filters referenced files through `ReadOnlySandboxPolicy`, and scrubs all
/// outbound text for secrets before returning the draft for human review.
pub fn extract_antigravity_l0(
    home_dir: &Path,
    session_id: &str,
) -> Result<ContextPacketDraft, BridgeError> {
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

    let mut raw = None;
    for db_path in candidates {
        if !db_path.exists() {
            continue;
        }
        if let Some(found) = load_raw_from_db(&db_path, session_id)? {
            raw = Some(found);
            break;
        }
    }

    let raw = raw.ok_or_else(|| {
        BridgeError::SessionNotFound(format!("antigravity session '{session_id}' not found"))
    })?;

    Ok(build_l0_draft(session_id, &raw))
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
    let (recent_user_chunks, recent_agent_chunks) = load_fts_chunks(&conn, session_id);

    Ok(Some(RawAntigravitySession {
        title,
        preview,
        workspace_path,
        recent_user_chunks,
        recent_agent_chunks,
    }))
}

fn load_fts_chunks(conn: &Connection, session_id: &str) -> (Vec<String>, Vec<String>) {
    let Ok(mut stmt) = conn.prepare(
        "SELECT user_body, agent_body \
         FROM conversations_fts \
         WHERE conversation_id = ?1 \
         ORDER BY chunk_index DESC \
         LIMIT 3",
    ) else {
        return (Vec::new(), Vec::new());
    };

    let mut users = Vec::new();
    let mut agents = Vec::new();
    if let Ok(rows) = stmt.query_map([session_id], |row| {
        let u: String = row.get(0)?;
        let a: String = row.get(1)?;
        Ok((u, a))
    }) {
        for (u, a) in rows.flatten() {
            if !u.trim().is_empty() {
                users.push(u);
            }
            if !a.trim().is_empty() {
                agents.push(a);
            }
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
        MAX_ASSUMPTIONS,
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
        source_session_updated_at: None,
        captured_at: Utc::now(),
        redactions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn extracts_scrubbed_l0_draft_filtering_sensitive_files_and_detecting_branch()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("repo");
        fs::create_dir_all(ws.join(".git"))?;
        fs::create_dir_all(ws.join("src"))?;
        fs::write(
            ws.join(".git").join("HEAD"),
            "ref: refs/heads/feat/cursor-pagination\n",
        )?;
        fs::write(ws.join("src").join("feed.ts"), "export const x = 1;")?;

        let agy_dir = dir.path().join(".gemini").join("antigravity");
        fs::create_dir_all(&agy_dir)?;
        let db = agy_dir.join("conversation_summaries.db");
        let conn = Connection::open(&db)?;
        let ws_uri = format!(r#"["file://{}"]"#, ws.display());
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                preview TEXT NOT NULL,
                workspace_uris TEXT NOT NULL
            );
            CREATE TABLE conversations_fts (
                conversation_id TEXT,
                chunk_index INTEGER,
                user_body TEXT,
                agent_body TEXT
            );",
        )?;
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4)",
            [
                "conv-l0-1",
                "Cursor pagination alignment",
                "Server switched to next_cursor",
                ws_uri.as_str(),
            ],
        )?;
        conn.execute(
            "INSERT INTO conversations_fts VALUES (?1, 1, ?2, ?3)",
            [
                "conv-l0-1",
                "Does the client still expect total on page 1?",
                "- Checked src/feed.ts and .env.production\n- Avoid leaking sk-proj-abcdefghijklmnopqrstuvwxyz123456 in logs",
            ],
        )?;
        drop(conn);

        let draft = extract_antigravity_l0(dir.path(), "conv-l0-1")?;
        assert_eq!(draft.branch_name.as_deref(), Some("feat/cursor-pagination"));
        assert_eq!(draft.files, vec!["src/feed.ts"]);
        assert!(
            draft
                .open_questions
                .iter()
                .any(|q| q.contains("total on page 1?"))
        );
        assert_eq!(draft.redactions.len(), 1);
        assert!(
            draft
                .findings
                .iter()
                .all(|f| !f.contains("abcdefghijklmnopqrstuvwxyz"))
        );
        assert!(
            draft
                .findings
                .iter()
                .any(|f| f.contains("[REDACTED_API_KEY]"))
        );
        Ok(())
    }
}
