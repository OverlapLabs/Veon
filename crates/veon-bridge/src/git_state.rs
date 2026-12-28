use std::fs;
use std::path::Path;
use std::process::Command;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use veon_protocol::ContextPacket;

/// Zero-token objective Git state captured locally from a mounted workspace.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCodeState {
    pub repo_identifier: Option<String>,
    pub branch_name: Option<String>,
    pub head_commit: Option<String>,
    pub dirty_files: Vec<String>,
}

/// Classifies why an approved L0 context packet drifted from local code or session state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextStalenessReason {
    #[default]
    Fresh,
    CodeChanged,
    SessionProgressed,
    CodeAndSessionChanged,
}

/// Detailed staleness comparison between an approved L0 packet, local Git state,
/// and the source session's latest local modification time (zero tokens).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextStalenessReport {
    pub is_stale: bool,
    pub reason: ContextStalenessReason,
    pub head_changed: bool,
    pub dirty_files_changed: bool,
    pub captured_head_commit: Option<String>,
    pub current_head_commit: Option<String>,
    pub current_branch: Option<String>,
    pub current_repo_identifier: Option<String>,
    pub current_dirty_files: Vec<String>,
    pub captured_session_updated_at: Option<DateTime<Utc>>,
    pub current_session_updated_at: Option<DateTime<Utc>>,
}

/// Captures sanitized repository identifier, branch, short HEAD SHA, and filtered dirty files
/// without reading file contents or spending any model tokens.
pub fn capture_workspace_git_state(workspace: &Path) -> GitCodeState {
    let branch_name = detect_git_branch(workspace);
    let head_commit = detect_head_commit(workspace);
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
                .filter(|path| !path.is_empty() && !is_sensitive_path(path))
                .take(128)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    GitCodeState {
        repo_identifier: detect_repo_identifier(workspace),
        branch_name,
        head_commit,
        dirty_files,
    }
}

/// Inspects whether an approved L0 context packet has drifted from the current local workspace.
pub fn inspect_context_staleness(
    packet: &ContextPacket,
    workspace: &Path,
) -> ContextStalenessReport {
    inspect_context_staleness_with_session(packet, workspace, None)
}

/// Inspects both code-state drift (HEAD / dirty files) and zero-token session cognitive drift
/// (`current_session_updated_at > packet.source_session_updated_at`).
pub fn inspect_context_staleness_with_session(
    packet: &ContextPacket,
    workspace: &Path,
    current_session_updated_at: Option<DateTime<Utc>>,
) -> ContextStalenessReport {
    let current = capture_workspace_git_state(workspace);
    let head_changed = match (
        packet.head_commit.as_deref(),
        current.head_commit.as_deref(),
    ) {
        (Some(captured), Some(now)) => captured != now,
        _ => false,
    };
    let mut captured_dirty = packet.dirty_files.clone();
    captured_dirty.sort_unstable();
    let mut current_dirty = current.dirty_files.clone();
    current_dirty.sort_unstable();
    let dirty_files_changed = packet.head_commit.is_some() && captured_dirty != current_dirty;
    let code_stale = head_changed || dirty_files_changed;

    let session_stale = match (packet.source_session_updated_at, current_session_updated_at) {
        (Some(captured), Some(now)) => now > captured + Duration::seconds(1),
        _ => false,
    };

    let reason = match (code_stale, session_stale) {
        (true, true) => ContextStalenessReason::CodeAndSessionChanged,
        (true, false) => ContextStalenessReason::CodeChanged,
        (false, true) => ContextStalenessReason::SessionProgressed,
        (false, false) => ContextStalenessReason::Fresh,
    };

    ContextStalenessReport {
        is_stale: reason != ContextStalenessReason::Fresh,
        reason,
        head_changed,
        dirty_files_changed,
        captured_head_commit: packet.head_commit.clone(),
        current_head_commit: current.head_commit,
        current_branch: current.branch_name,
        current_repo_identifier: current.repo_identifier,
        current_dirty_files: current.dirty_files,
        captured_session_updated_at: packet.source_session_updated_at,
        current_session_updated_at,
    }
}

pub(crate) fn detect_git_branch(workspace: &Path) -> Option<String> {
    if let Ok(output) = Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(workspace)
        .output()
        && output.status.success()
    {
        let raw = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if !raw.is_empty() && raw != "HEAD" {
            return Some(raw);
        }
    }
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

fn detect_head_commit(workspace: &Path) -> Option<String> {
    if let Ok(output) = Command::new("git")
        .args(["rev-parse", "--short=12", "HEAD"])
        .current_dir(workspace)
        .output()
        && output.status.success()
    {
        let sha = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if !sha.is_empty() {
            return Some(sha);
        }
    }
    let head = fs::read_to_string(workspace.join(".git").join("HEAD")).ok()?;
    let trimmed = head.trim();
    if let Some(ref_name) = trimmed.strip_prefix("ref: ") {
        fs::read_to_string(workspace.join(".git").join(ref_name))
            .ok()
            .map(|value| value.trim().chars().take(12).collect())
    } else if trimmed.len() >= 7 {
        Some(trimmed.chars().take(12).collect())
    } else {
        None
    }
}

fn detect_repo_identifier(workspace: &Path) -> Option<String> {
    let config = fs::read_to_string(workspace.join(".git").join("config")).ok()?;
    let remote = config
        .lines()
        .skip_while(|line| !line.trim().eq("[remote \"origin\"]"))
        .skip(1)
        .take_while(|line| !line.trim().starts_with('['))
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
    use chrono::Utc;
    use veon_protocol::{ContextPacketId, ParticipantId, RoomId};

    use super::*;

    #[test]
    fn detects_detached_head_and_staleness_on_dirty_change()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("demo");
        fs::create_dir_all(ws.join(".git"))?;
        fs::write(ws.join(".git").join("HEAD"), "abcdef1234567890abcdef\n")?;

        let state = capture_workspace_git_state(&ws);
        assert_eq!(state.head_commit.as_deref(), Some("abcdef123456"));
        assert_eq!(state.branch_name.as_deref(), Some("abcdef1"));

        let packet = ContextPacket {
            id: ContextPacketId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            version: 1,
            summary: "s".to_owned(),
            goal: "g".to_owned(),
            head_commit: Some("000000000000".to_owned()),
            approved_at: Utc::now(),
            ..Default::default()
        };
        let report = inspect_context_staleness(&packet, &ws);
        assert!(report.is_stale);
        assert_eq!(report.reason, ContextStalenessReason::CodeChanged);
        assert!(report.head_changed);
        Ok(())
    }

    #[test]
    fn distinguishes_cognitive_session_staleness_from_code_staleness()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("demo");
        fs::create_dir_all(ws.join(".git"))?;
        fs::write(ws.join(".git").join("HEAD"), "abcdef1234567890abcdef\n")?;

        let captured_ts = Utc::now() - Duration::minutes(15);
        let packet = ContextPacket {
            id: ContextPacketId::new(),
            room_id: RoomId::new(),
            participant_id: ParticipantId::new(),
            version: 1,
            summary: "s".to_owned(),
            goal: "g".to_owned(),
            head_commit: Some("abcdef123456".to_owned()),
            source_session_updated_at: Some(captured_ts),
            approved_at: Utc::now(),
            ..Default::default()
        };

        let fresh = inspect_context_staleness_with_session(&packet, &ws, Some(captured_ts));
        assert!(!fresh.is_stale);
        assert_eq!(fresh.reason, ContextStalenessReason::Fresh);

        let progressed = inspect_context_staleness_with_session(
            &packet,
            &ws,
            Some(captured_ts + Duration::minutes(5)),
        );
        assert!(progressed.is_stale);
        assert_eq!(progressed.reason, ContextStalenessReason::SessionProgressed);
        Ok(())
    }
}
