use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde_json::Value;
use veon_protocol::{AdapterCapabilityMode, AdapterKind, SessionAttachMode};

use crate::adapter::LocalHandoffTarget;
use crate::discovery::{parse_flexible_timestamp, session_name, truncate_preview};
use crate::error::BridgeError;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};

const MAX_METADATA_LINES: usize = 64;
const TITLE_TAIL_BYTES: u64 = 64 * 1024;

/// Discovers local Claude Code sessions stored as append-only JSONL files under `~/.claude/projects/`.
pub fn discover_claude_sessions(
    home_dir: &Path,
    limit: usize,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let projects_root = home_dir.join(".claude").join("projects");
    if !projects_root.exists() {
        return Ok(Vec::new());
    }

    let mut sessions = Vec::new();
    for project_entry in fs::read_dir(&projects_root)? {
        let Ok(project_entry) = project_entry else {
            continue;
        };
        let project_path = project_entry.path();
        if !project_path.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&project_path) else {
            continue;
        };
        for file_entry in files.flatten() {
            let path = file_entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            if let Ok(Some(session)) = parse_claude_jsonl_metadata(&path) {
                sessions.push(session);
            }
        }
    }

    sessions.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
    sessions.truncate(limit);
    Ok(sessions)
}

/// Inspect only the selected JSONL file. A duplicate ID across projects is ambiguous.
pub(crate) fn handoff_target(home: &Path, id: &str) -> Option<LocalHandoffTarget> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Metadata {
        session_id: String,
        cwd: PathBuf,
    }

    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    let mut target = None;
    let file_name = format!("{id}.jsonl");
    for project in fs::read_dir(home.join(".claude/projects")).ok()? {
        let project = project.ok()?;
        if !project.file_type().ok()?.is_dir() {
            continue;
        }
        let file = project.path().join(&file_name);
        if !file.try_exists().ok()? {
            continue;
        }
        if target.is_some() || !file.symlink_metadata().ok()?.is_file() {
            return None;
        }
        let session = BufReader::new(File::open(&file).ok()?)
            .lines()
            .take(MAX_METADATA_LINES)
            .find_map(|line| serde_json::from_str::<Metadata>(&line.ok()?).ok())?;
        if session.session_id != id || !session.cwd.is_absolute() {
            return None;
        }
        target = Some(LocalHandoffTarget {
            workspace: session.cwd,
            active_writer_detected: false,
        });
    }
    target
}

fn parse_claude_jsonl_metadata(path: &Path) -> Result<Option<DiscoveredSession>, BridgeError> {
    let file = File::open(path)?;
    let fallback_mtime = file
        .metadata()
        .and_then(|m| m.modified())
        .map_or_else(|_| Utc::now(), chrono::DateTime::<Utc>::from);

    let mut reader = BufReader::new(file);
    let mut session_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_owned();
    let mut cwd: Option<PathBuf> = None;
    let mut git_branch: Option<String> = None;
    let mut preview = String::new();
    let mut latest_ts = None;
    let mut titles = Vec::new();

    for line in reader.by_ref().lines().take(MAX_METADATA_LINES).flatten() {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        // A copied title record must never rebind the session to a different conversation.
        if let Some(title) = NativeTitle::from_record(&value) {
            titles.push(title);
            continue;
        }
        if let Some(id) = value.get("sessionId").and_then(Value::as_str)
            && !id.trim().is_empty()
        {
            id.clone_into(&mut session_id);
        }
        if cwd.is_none()
            && let Some(dir) = value.get("cwd").and_then(Value::as_str)
            && !dir.trim().is_empty()
        {
            cwd = Some(PathBuf::from(dir));
        }
        if git_branch.is_none()
            && let Some(branch) = value.get("gitBranch").and_then(Value::as_str)
            && !branch.trim().is_empty()
        {
            git_branch = Some(branch.to_owned());
        }
        if let Some(ts) = value
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(parse_flexible_timestamp)
        {
            latest_ts = Some(latest_ts.map_or(ts, |prev: chrono::DateTime<Utc>| prev.max(ts)));
        }
        if preview.is_empty()
            && value.get("type").and_then(Value::as_str) == Some("user")
            && let Some(text) = extract_claude_message_text(&value)
        {
            preview = text;
        }
    }

    if session_id.is_empty() {
        return Ok(None);
    }

    // Claude appends renames. A failed tail read must not hide an otherwise valid session.
    let _ = read_title_tail(reader, &mut titles);
    let name = titles
        .into_iter()
        .filter(|title| title.session_id == session_id)
        .filter_map(|t| session_name(&t.raw, &session_id).map(|name| (t.custom, name)))
        .max_by_key(|(custom, _)| *custom)
        .map(|(_, name)| name);
    let title = if preview.is_empty() {
        "Claude Code".to_owned()
    } else {
        truncate_preview(&preview, 60)
    };

    Ok(Some(DiscoveredSession {
        adapter_kind: AdapterKind::ClaudeCode,
        capability_mode: AdapterCapabilityMode::Active,
        surface: SessionSurface::Cli,
        session_id,
        name,
        title,
        preview: truncate_preview(&preview, 160),
        workspace_path: cwd,
        git_branch,
        model: None,
        updated_at: latest_ts.unwrap_or(fallback_mtime),
        active_writer_detected: false,
        supported_attach_modes: vec![
            SessionAttachMode::ContinueInPlace,
            SessionAttachMode::ForkNewSession,
        ],
        recommended_attach_mode: SessionAttachMode::ContinueInPlace,
        refresh_mechanisms: vec![
            RefreshMechanism::CliResumeSharedStore,
            RefreshMechanism::WorkspaceFileAndMcp,
        ],
    }))
}

struct NativeTitle {
    session_id: String,
    raw: String,
    custom: bool,
}

impl NativeTitle {
    fn from_record(value: &Value) -> Option<Self> {
        let text = |key| value.get(key).and_then(Value::as_str);
        let (raw, custom) = if let Some(name) = text("customTitle") {
            (name, true)
        } else if let Some(name) = text("aiTitle").or_else(|| text("autoTitle")) {
            (name, false)
        } else {
            match text("type")? {
                "custom-title" => (text("title")?, true),
                "ai-title" | "auto-title" => (text("title")?, false),
                _ => return None,
            }
        };
        Some(Self {
            session_id: text("sessionId")?.to_owned(),
            raw: raw.to_owned(),
            custom,
        })
    }
}

fn read_title_tail(
    mut reader: BufReader<File>,
    titles: &mut Vec<NativeTitle>,
) -> std::io::Result<()> {
    let head_end = reader.stream_position()?;
    let len = reader.get_ref().metadata()?.len();
    if head_end >= len {
        return Ok(());
    }
    // If the tail begins inside a JSON record (or UTF-8 character), discard the fragment.
    let start = len.saturating_sub(TITLE_TAIL_BYTES + 1).max(head_end);
    reader.seek(SeekFrom::Start(start))?;
    let lines = reader.take(len - start).split(b'\n');
    for line in lines.skip(usize::from(start > head_end)) {
        if let Ok(value) = serde_json::from_slice::<Value>(&line?)
            && let Some(title) = NativeTitle::from_record(&value)
        {
            titles.push(title);
        }
    }
    Ok(())
}

fn extract_claude_message_text(value: &Value) -> Option<String> {
    let content = value.pointer("/message/content")?;
    if let Some(text) = content.as_str() {
        let trimmed = text.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_owned());
    }
    if let Some(items) = content.as_array() {
        for item in items {
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_uses_exact_metadata_even_for_old_sessions() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let projects = home.join(".claude/projects");
        let project = projects.join("one");
        fs::create_dir_all(&project)?;
        for index in 0..21 {
            let id = format!("old-{index}");
            fs::write(
                project.join(format!("{id}.jsonl")),
                serde_json::json!({
                    "sessionId": id, "cwd": home, "timestamp": (1_700_000_000 + index).to_string()
                })
                .to_string(),
            )?;
        }
        assert!(
            discover_claude_sessions(home, 20)?
                .iter()
                .all(|s| s.session_id != "old-0")
        );
        assert_eq!(
            handoff_target(home, "old-0").ok_or("missing")?.workspace,
            home
        );
        assert!(handoff_target(home, "../one/old-0").is_none());
        fs::copy(project.join("old-0.jsonl"), project.join("wrong.jsonl"))?;
        assert!(handoff_target(home, "wrong").is_none());
        fs::create_dir(projects.join("two"))?;
        fs::copy(
            project.join("old-0.jsonl"),
            projects.join("two/old-0.jsonl"),
        )?;
        assert!(handoff_target(home, "old-0").is_none());
        Ok(())
    }

    #[test]
    fn discovers_claude_code_jsonl_sessions() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let proj_dir = dir
            .path()
            .join(".claude")
            .join("projects")
            .join("-Users-dev-repo-Veon");
        fs::create_dir_all(&proj_dir)?;

        let jsonl = concat!(
            r#"{"sessionId":"claude-sess-42","cwd":"/Users/dev/repo/Veon","gitBranch":"feat/cache","timestamp":"2026-12-25T08:10:00Z","type":"user","message":{"role":"user","content":"Why are 6 checkout permission checks missing cache?"}}"#,
            "\n"
        );
        fs::write(proj_dir.join("claude-sess-42.jsonl"), jsonl)?;

        let found = discover_claude_sessions(dir.path(), 10)?;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].session_id, "claude-sess-42");
        assert_eq!(found[0].git_branch.as_deref(), Some("feat/cache"));
        assert_eq!(
            found[0].workspace_path,
            Some(PathBuf::from("/Users/dev/repo/Veon"))
        );
        assert!(found[0].name.is_none());
        assert!(found[0].title.contains("checkout permission checks"));
        Ok(())
    }

    #[test]
    fn reads_native_names_without_changing_the_session_or_preview()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("thread.jsonl");
        for metadata in [
            r#"{"sessionId":"thread","type":"ai-title","aiTitle":"优化分页"}"#,
            r#"{"sessionId":"thread","type":"auto-title","autoTitle":"优化分页"}"#,
            r#"{"sessionId":"thread","type":"auto-title","title":"优化分页"}"#,
        ] {
            let transcript = [
                r#"{"sessionId":"thread","type":"user","message":{"content":"[Veon Group Alignment] initial prompt"}}"#,
                metadata,
                r#"{"sessionId":"other","type":"custom-title","customTitle":"Other project"}"#,
            ];
            fs::write(&file, transcript.join("\n"))?;
            let found = parse_claude_jsonl_metadata(&file)?.ok_or("missing session")?;
            assert_eq!(found.session_id, "thread");
            assert_eq!(found.name.as_deref(), Some("优化分页"));
            assert_eq!(found.title, "[Veon Group Alignment] initial prompt");
            assert_eq!(found.preview, found.title);
        }
        Ok(())
    }

    #[test]
    fn latest_custom_name_in_large_session_wins_over_generated_names()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("thread.jsonl");
        let transcript = [
            r#"{"sessionId":"thread","type":"custom-title","customTitle":"Old"}"#,
            &"{}\n".repeat(MAX_METADATA_LINES),
            &serde_json::json!({"body":"正文".repeat(20_000)}).to_string(),
            r#"{"sessionId":"thread","type":"custom-title","customTitle":"  新的  名称  "}"#,
            r#"{"sessionId":"thread","type":"ai-title","aiTitle":"Generated"}"#,
            r#"{"sessionId":"other","type":"custom-title","customTitle":"Foreign"}"#,
            r#"{"sessionId":"thread","type":"custom-title","customTitle":"thread"}"#,
            r#"{"type":"custom-title","customTitle":"Missing ID"}"#,
            r#"{"sessionId":"thread","type":"custom-title","#,
        ];
        fs::write(&file, transcript.join("\n"))?;
        let found = parse_claude_jsonl_metadata(&file)?.ok_or("missing session")?;
        assert_eq!(found.name.as_deref(), Some("新的 名称"));
        assert_eq!(found.session_id, "thread");
        assert_eq!(found.title, "Claude Code");
        assert_eq!(found.preview, "");
        Ok(())
    }

    #[test]
    fn missing_names_never_expose_session_ids_or_unrelated_titles()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("thread.jsonl");
        let transcript = [
            r#"{"sessionId":"thread","type":"system","title":"Unrelated message"}"#,
            r#"{"sessionId":"thread","type":"ai-title","aiTitle":"thread"}"#,
            r#"{"sessionId":"thread","type":"custom-title","customTitle":"  "}"#,
        ];
        fs::write(&file, transcript.join("\n"))?;
        let found = parse_claude_jsonl_metadata(&file)?.ok_or("missing session")?;
        assert!(found.name.is_none());
        assert_eq!(found.title, "Claude Code");
        Ok(())
    }
}
