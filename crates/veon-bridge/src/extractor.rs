use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use veon_protocol::{ContextPacket, ContextPacketId, ParticipantId, RoomId};

use crate::discovery::truncate_preview;
pub(crate) use crate::extractor_antigravity::extract_antigravity_draft_and_excerpts;
pub use crate::extractor_antigravity::extract_antigravity_l0;
use crate::extractor_parse::extract_safe_files;
use crate::git_state::detect_git_branch;
pub use crate::git_state::{
    ContextStalenessReason, ContextStalenessReport, GitCodeState, capture_workspace_git_state,
    inspect_context_staleness, inspect_context_staleness_with_session,
};
use crate::l0_summary::L0SummarySource;
use crate::scrubber::{SecretFinding, scrub_outbound_text};
use crate::session::DiscoveredSession;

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
    pub summary_source: L0SummarySource,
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
        veon_protocol::AdapterKind::GrokBuild => "grok_build",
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
        summary_source: L0SummarySource::RuleBased,
        captured_at: Utc::now(),
        redactions,
    }
}

/// Compares the approved L0 code state with the attached workspace without reading source files.
pub fn context_packet_is_stale(packet: &ContextPacket, workspace: &Path) -> bool {
    inspect_context_staleness(packet, workspace).is_stale
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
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
