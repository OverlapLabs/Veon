use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use veon_protocol::{AdapterCapabilityMode, AdapterKind, SessionAttachMode};

use crate::discovery::{parse_file_uri, parse_flexible_timestamp, session_name, truncate_preview};
use crate::error::BridgeError;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};

/// Discovers both Antigravity App (GUI) and Antigravity CLI (`agy`) local conversations.
///
/// - GUI index: `~/.gemini/antigravity/conversation_summaries.db`
/// - CLI index: `~/.gemini/antigravity-cli/conversation_summaries.db`
/// - CLI fallback cache: `~/.gemini/antigravity-cli/cache/last_conversations.json`
pub fn discover_antigravity_sessions(
    home_dir: &Path,
    limit: usize,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let mut sessions = Vec::new();
    let mut seen_ids = HashSet::new();

    let gui_db = home_dir
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    if gui_db.exists() {
        let mut from_gui = read_summaries_db(&gui_db, SessionSurface::Gui, limit)?;
        for s in &from_gui {
            seen_ids.insert(s.session_id.clone());
        }
        sessions.append(&mut from_gui);
    }

    let cli_db = home_dir
        .join(".gemini")
        .join("antigravity-cli")
        .join("conversation_summaries.db");
    if cli_db.exists() {
        let mut from_cli_db = read_summaries_db(&cli_db, SessionSurface::Cli, limit)?;
        from_cli_db.retain(|s| seen_ids.insert(s.session_id.clone()));
        sessions.append(&mut from_cli_db);
    }

    let cli_cache = home_dir
        .join(".gemini")
        .join("antigravity-cli")
        .join("cache")
        .join("last_conversations.json");
    if cli_cache.exists()
        && let Ok(mut from_cli) = read_cli_cache(&cli_cache, &seen_ids)
    {
        sessions.append(&mut from_cli);
    }

    sessions.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
    sessions.truncate(limit);
    Ok(sessions)
}

fn read_summaries_db(
    db_path: &Path,
    default_surface: SessionSurface,
    limit: usize,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| BridgeError::Internal(format!("open antigravity db failed: {err}")))?;

    let mut stmt = conn
        .prepare(
            "SELECT conversation_id, COALESCE(title, ''), COALESCE(preview, ''), \
                    COALESCE(workspace_uris, ''), CAST(last_modified_time AS TEXT), \
                    COALESCE(app_data_dir, ''), COALESCE(not_fully_idle, 1) \
             FROM conversation_summaries \
             WHERE killed = 0 AND trim(conversation_id) <> '' \
             ORDER BY last_modified_time DESC, conversation_id DESC \
             LIMIT ?1",
        )
        .map_err(|err| BridgeError::Internal(format!("prepare antigravity query failed: {err}")))?;

    let rows = stmt
        .query_map([super::sql_limit(limit)], |row| {
            let conversation_id: String = row.get(0)?;
            let title: String = row.get(1)?;
            let preview: String = row.get(2)?;
            let workspace_uris: String = row.get(3)?;
            let modified_raw: Option<String> = row.get(4)?;
            let app_data_dir: String = row.get(5)?;
            let not_fully_idle: i64 = row.get(6)?;
            Ok((
                conversation_id,
                title,
                preview,
                workspace_uris,
                modified_raw,
                app_data_dir,
                not_fully_idle,
            ))
        })
        .map_err(|err| BridgeError::Internal(format!("query antigravity db failed: {err}")))?;

    let mut out = Vec::new();
    for item in rows {
        let Some((id, title, preview, workspace_uris, modified_raw, app_data_dir, not_fully_idle)) =
            super::metadata_row(item)?
        else {
            continue;
        };

        let surface = if app_data_dir.contains("cli") {
            SessionSurface::Cli
        } else {
            default_surface
        };
        let refresh_mechanisms = match surface {
            SessionSurface::Cli => vec![
                RefreshMechanism::CliResumeSharedStore,
                RefreshMechanism::WorkspaceFileAndMcp,
            ],
            // Antigravity GUI and `agy` use separate stores. Veon cannot append to the
            // GUI trajectory, so the deterministic handoff is the only supported refresh.
            SessionSurface::Gui | SessionSurface::Unknown => {
                vec![RefreshMechanism::WorkspaceFileAndMcp]
            }
        };

        let display_title = if title.trim().is_empty() {
            truncate_preview(&preview, 60)
        } else {
            title.trim().to_owned()
        };

        let (supported_attach_modes, recommended_attach_mode) = match surface {
            SessionSurface::Cli => (
                vec![
                    SessionAttachMode::ContinueInPlace,
                    SessionAttachMode::ForkNewSession,
                ],
                SessionAttachMode::ContinueInPlace,
            ),
            // A GUI session is used as a read-only discussion copy. It never mutates the
            // original GUI thread and exposes no misleading continue/fork choice.
            SessionSurface::Gui | SessionSurface::Unknown => (
                vec![SessionAttachMode::ForkNewSession],
                SessionAttachMode::ForkNewSession,
            ),
        };

        out.push(DiscoveredSession {
            adapter_kind: AdapterKind::Antigravity,
            capability_mode: AdapterCapabilityMode::Active,
            surface,
            name: session_name(&title, &id),
            session_id: id,
            title: display_title,
            preview: truncate_preview(&preview, 160),
            workspace_path: extract_first_workspace_path(&workspace_uris),
            git_branch: None,
            model: None,
            updated_at: modified_raw
                .as_deref()
                .and_then(parse_flexible_timestamp)
                .unwrap_or_else(Utc::now),
            active_writer_detected: not_fully_idle != 0,
            supported_attach_modes,
            recommended_attach_mode,
            refresh_mechanisms,
        });
    }
    Ok(out)
}

fn read_cli_cache(
    cache_path: &Path,
    seen_ids: &HashSet<String>,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let raw = fs::read_to_string(cache_path)?;
    let map: HashMap<String, String> = serde_json::from_str(&raw)?;
    let mtime = fs::metadata(cache_path)
        .and_then(|m| m.modified())
        .map_or_else(|_| Utc::now(), chrono::DateTime::<Utc>::from);

    let mut out = Vec::new();
    for (workspace, session_id) in map {
        if seen_ids.contains(&session_id) {
            continue;
        }
        let ws_path = PathBuf::from(&workspace);
        let title = ws_path.file_name().and_then(|n| n.to_str()).map_or_else(
            || "Antigravity CLI session".to_owned(),
            |n| format!("agy · {n}"),
        );

        out.push(DiscoveredSession {
            adapter_kind: AdapterKind::Antigravity,
            capability_mode: AdapterCapabilityMode::Active,
            surface: SessionSurface::Cli,
            session_id,
            name: None,
            title,
            preview: format!("Workspace: {workspace}"),
            workspace_path: Some(ws_path),
            git_branch: None,
            model: None,
            updated_at: mtime,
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
        });
    }
    Ok(out)
}

fn extract_first_workspace_path(raw: &str) -> Option<PathBuf> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_antigravity_gui_sqlite_and_cli_cache() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let gui_dir = dir.path().join(".gemini").join("antigravity");
        fs::create_dir_all(&gui_dir)?;
        let db_path = gui_dir.join("conversation_summaries.db");

        let conn = Connection::open(&db_path)?;
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT NOT NULL,
                last_modified_time DATETIME NOT NULL,
                app_data_dir TEXT NOT NULL DEFAULT '',
                not_fully_idle NUMERIC NOT NULL DEFAULT 0,
                killed NUMERIC NOT NULL DEFAULT 0
            );
            INSERT INTO conversation_summaries VALUES (
                'conv-gui-1', 'Rate limit triage', 'Checking 429 Retry-After headers',
                '[\"file:///Users/dev/repo/Veon\"]', '2026-12-25 08:00:00',
                'antigravity', 1, 0
            );",
        )?;
        drop(conn);

        let cli_cache_dir = dir
            .path()
            .join(".gemini")
            .join("antigravity-cli")
            .join("cache");
        fs::create_dir_all(&cli_cache_dir)?;
        fs::write(
            cli_cache_dir.join("last_conversations.json"),
            r#"{"/Users/dev/repo/Veon":"conv-cli-2"}"#,
        )?;

        let found = discover_antigravity_sessions(dir.path(), 10)?;
        assert_eq!(found.len(), 2);

        let gui = found
            .iter()
            .find(|s| s.session_id == "conv-gui-1")
            .ok_or("missing gui session")?;
        assert_eq!(gui.surface, SessionSurface::Gui);
        assert!(gui.active_writer_detected);
        assert_eq!(
            gui.supported_attach_modes,
            vec![SessionAttachMode::ForkNewSession]
        );
        assert_eq!(
            gui.refresh_mechanisms,
            vec![RefreshMechanism::WorkspaceFileAndMcp]
        );
        assert_eq!(
            gui.workspace_path,
            Some(PathBuf::from("/Users/dev/repo/Veon"))
        );

        let cli = found
            .iter()
            .find(|s| s.session_id == "conv-cli-2")
            .ok_or("missing cli session")?;
        assert_eq!(cli.surface, SessionSurface::Cli);
        assert!(
            cli.refresh_mechanisms
                .contains(&RefreshMechanism::CliResumeSharedStore)
        );
        Ok(())
    }
}
