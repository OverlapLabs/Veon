use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;

use chrono::Utc;
use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use veon_protocol::{ContextPacket, ContextPacketId, ParticipantId, RoomId};

use crate::discovery::{parse_file_uri, truncate_preview};
use crate::error::BridgeError;
use crate::sandbox::ReadOnlySandboxPolicy;
use crate::scrubber::{SecretFinding, scrub_outbound_text};
use crate::session::DiscoveredSession;

const MAX_FINDINGS: usize = 5;
const MAX_ASSUMPTIONS: usize = 3;
const MAX_FILES: usize = 8;

static FILE_REF_REGEX: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|[\s`'(\x22\[])((?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9_.-]+\.(?:rs|ts|tsx|js|jsx|sql|toml|md|json|py|go|css|html))\b",
    )
    .ok()
});

/// Editable L0 context draft extracted locally for 3-second human approval before joining a room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextPacketDraft {
    pub session_id: String,
    pub summary: String,
    pub goal: String,
    pub findings: Vec<String>,
    pub contracts: Vec<String>,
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
            assumptions: self.assumptions,
            files: self.files,
            tool_name: self.tool_name,
            branch_name: self.branch_name,
            repo_identifier: self.repo_identifier,
            head_commit: self.head_commit,
            dirty_files: self.dirty_files,
            local_session_ref: Some(self.session_id),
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

#[derive(Default)]
struct GitCodeState {
    repo_identifier: Option<String>,
    head_commit: Option<String>,
    dirty_files: Vec<String>,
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
        .map(capture_git_state)
        .unwrap_or_default();
    ContextPacketDraft {
        session_id: session.session_id.clone(),
        summary: truncate_preview(&summary_src, 260),
        goal,
        findings,
        contracts: Vec::new(),
        assumptions: Vec::new(),
        files,
        tool_name,
        branch_name,
        repo_identifier: git_state.repo_identifier,
        head_commit: git_state.head_commit,
        dirty_files: git_state.dirty_files,
        captured_at: Utc::now(),
        redactions,
    }
}

/// Compares the approved L0 code state with the attached workspace without reading source files.
pub fn context_packet_is_stale(packet: &ContextPacket, workspace: &Path) -> bool {
    let current = capture_git_state(workspace);
    let head_changed = packet
        .head_commit
        .as_deref()
        .zip(current.head_commit.as_deref())
        .is_some_and(|(captured, now)| captured != now);
    let mut captured_dirty = packet.dirty_files.clone();
    captured_dirty.sort_unstable();
    let mut current_dirty = current.dirty_files;
    current_dirty.sort_unstable();
    head_changed || captured_dirty != current_dirty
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
            "SELECT title, preview, workspace_uris \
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

    let assumptions: Vec<String> = extract_questions(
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
        .map(capture_git_state)
        .unwrap_or_default();
    ContextPacketDraft {
        session_id: session_id.to_owned(),
        summary,
        goal,
        findings,
        contracts: Vec::new(),
        assumptions,
        files,
        tool_name: "antigravity".to_owned(),
        branch_name,
        repo_identifier: git_state.repo_identifier,
        head_commit: git_state.head_commit,
        dirty_files: git_state.dirty_files,
        captured_at: Utc::now(),
        redactions,
    }
}

fn extract_bullet_points(chunks: &[String], max_items: usize) -> Vec<String> {
    let mut out = Vec::new();
    for chunk in chunks {
        for raw_line in chunk.lines() {
            let trimmed = raw_line.trim();
            if trimmed.len() < 12 {
                continue;
            }
            let cleaned = trimmed
                .trim_start_matches(['-', '*', '•'])
                .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
                .trim();
            if cleaned.len() < 12 || cleaned.starts_with("```") || cleaned.starts_with('#') {
                continue;
            }
            let item = truncate_preview(cleaned, 150);
            if !out.contains(&item) {
                out.push(item);
                if out.len() >= max_items {
                    return out;
                }
            }
        }
    }
    out
}

fn extract_questions(
    user_chunks: &[String],
    agent_chunks: &[String],
    max_items: usize,
) -> Vec<String> {
    let mut out = Vec::new();
    for chunk in user_chunks.iter().chain(agent_chunks.iter()) {
        for line in chunk.lines() {
            let trimmed = line.trim().trim_start_matches(['-', '*', '•']).trim();
            if trimmed.len() < 8 || trimmed.starts_with("```") {
                continue;
            }
            if trimmed.ends_with('?') || trimmed.ends_with('？') {
                let item = truncate_preview(trimmed, 140);
                if !out.contains(&item) {
                    out.push(item);
                    if out.len() >= max_items {
                        return out;
                    }
                }
            }
        }
    }
    out
}

fn extract_safe_files(text: &str, workspace_root: Option<&Path>) -> Vec<String> {
    let Some(regex) = FILE_REF_REGEX.as_ref() else {
        return Vec::new();
    };
    let policy =
        workspace_root.and_then(|root| ReadOnlySandboxPolicy::new(root.to_path_buf()).ok());
    let mut out = Vec::new();

    for caps in regex.captures_iter(text) {
        let Some(m) = caps.get(1) else {
            continue;
        };
        let raw_candidate = m.as_str().trim();
        let candidate = if let Some(root) = workspace_root {
            let root_str = root.to_string_lossy();
            raw_candidate
                .strip_prefix(root_str.as_ref())
                .map_or(raw_candidate, |rel| rel.trim_start_matches('/'))
        } else {
            raw_candidate
        };

        if let Some(p) = policy.as_ref() {
            if p.validate_read_path(Path::new(candidate)).is_err() {
                continue;
            }
        } else {
            let lower = candidate.to_ascii_lowercase();
            let has_secret_ext = Path::new(candidate)
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("pem") || ext.eq_ignore_ascii_case("key")
                });
            if lower.contains(".env") || lower.contains(".ssh") || has_secret_ext {
                continue;
            }
        }

        if !out.iter().any(|existing| existing == candidate) {
            out.push(candidate.to_owned());
            if out.len() >= MAX_FILES {
                break;
            }
        }
    }
    out
}

fn extract_workspace_from_uris(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(uris) = serde_json::from_str::<Vec<String>>(trimmed) {
        for uri in uris {
            if let Some(path) = parse_file_uri(&uri) {
                return Some(path);
            }
        }
    }
    for part in trimmed.split([',', '\n', ' ']) {
        if let Some(path) = parse_file_uri(part) {
            return Some(path);
        }
    }
    None
}

fn detect_git_branch(workspace: &Path) -> Option<String> {
    let head = fs::read_to_string(workspace.join(".git").join("HEAD")).ok()?;
    let trimmed = head.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        return Some(branch.to_owned());
    }
    if trimmed.len() >= 7 {
        return Some(trimmed[..7].to_owned());
    }
    None
}

fn capture_git_state(workspace: &Path) -> GitCodeState {
    let head_file = workspace.join(".git").join("HEAD");
    let head = fs::read_to_string(&head_file).ok();
    let head_commit = head.as_deref().and_then(|raw| {
        let trimmed = raw.trim();
        let ref_name = trimmed.strip_prefix("ref: ")?;
        fs::read_to_string(workspace.join(".git").join(ref_name))
            .ok()
            .map(|value| value.trim().chars().take(12).collect())
    });
    let dirty_files = Command::new("git")
        .args(["status", "--porcelain=v1", "--untracked-files=all"])
        .current_dir(workspace)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| {
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter_map(|line| line.get(3..))
                .map(str::trim)
                .filter(|path| !is_sensitive_path(path))
                .take(128)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    GitCodeState {
        repo_identifier: detect_repo_identifier(workspace),
        head_commit,
        dirty_files,
    }
}

fn detect_repo_identifier(workspace: &Path) -> Option<String> {
    let config = fs::read_to_string(workspace.join(".git").join("config")).ok()?;
    let remote = config
        .lines()
        .skip_while(|line| !line.trim().eq("[remote \"origin\"]"))
        .skip(1)
        .find_map(|line| line.trim().strip_prefix("url = "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(sanitize_remote_identifier);
    remote.or_else(|| {
        workspace
            .file_name()
            .and_then(|name| name.to_str())
            .map(ToOwned::to_owned)
    })
}

fn sanitize_remote_identifier(remote: &str) -> String {
    let without_credentials = remote.rsplit_once('@').map_or(remote, |(_, suffix)| suffix);
    without_credentials
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .to_owned()
}

fn is_sensitive_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let extension_is = |extension: &str| {
        Path::new(path)
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case(extension))
    };
    lower.contains(".env")
        || lower.contains(".ssh/")
        || extension_is("pem")
        || extension_is("key")
        || extension_is("p12")
}

#[cfg(test)]
mod tests {
    use super::*;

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
                .assumptions
                .iter()
                .any(|a| a.contains("total on page 1?"))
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
