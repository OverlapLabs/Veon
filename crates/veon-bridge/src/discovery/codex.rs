use std::collections::HashSet;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use veon_protocol::{AdapterCapabilityMode, AdapterKind, SessionAttachMode};

use crate::adapter::LocalHandoffTarget;
use crate::discovery::{timestamp_from_epoch, truncate_preview};
use crate::error::BridgeError;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};

/// Discovers local `OpenAI` Codex threads (Desktop App / VS Code / CLI) from `~/.codex/state_5.sqlite`
/// and checks `~/.codex/sqlite/codex.db` for active streaming writers to prevent writer conflicts.
pub fn discover_codex_sessions(
    home_dir: &Path,
    limit: usize,
) -> Result<Vec<DiscoveredSession>, BridgeError> {
    let state_db = home_dir.join(".codex").join("state_5.sqlite");
    if !state_db.exists() {
        return Ok(Vec::new());
    }

    let active_turns =
        read_active_writer_threads(&home_dir.join(".codex").join("sqlite").join("codex.db"));

    let conn = Connection::open_with_flags(
        &state_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| BridgeError::Internal(format!("open codex state db failed: {err}")))?;

    let mut stmt = conn
        .prepare(
            "SELECT id, cwd, title, preview, source, git_branch, model, \
                    COALESCE(updated_at_ms, updated_at * 1000) AS sort_ts \
             FROM threads \
             WHERE archived = 0 \
             ORDER BY sort_ts DESC \
             LIMIT ?1",
        )
        .map_err(|err| BridgeError::Internal(format!("prepare codex query failed: {err}")))?;

    let limit_i64 = i64::try_from(limit).unwrap_or(20);
    let rows = stmt
        .query_map([limit_i64], |row| {
            let id: String = row.get(0)?;
            let cwd: String = row.get(1)?;
            let title: String = row.get(2)?;
            let preview: String = row.get(3)?;
            let source: String = row.get(4)?;
            let git_branch: Option<String> = row.get(5)?;
            let model: Option<String> = row.get(6)?;
            let sort_ts: i64 = row.get(7)?;
            Ok((id, cwd, title, preview, source, git_branch, model, sort_ts))
        })
        .map_err(|err| BridgeError::Internal(format!("query codex threads failed: {err}")))?;

    let mut out = Vec::new();
    for item in rows {
        let (id, cwd, title, preview, source, git_branch, model, sort_ts) =
            item.map_err(|err| BridgeError::Internal(format!("decode codex row: {err}")))?;

        let surface = classify_codex_surface(&source);
        let refresh_mechanisms = match surface {
            SessionSurface::Gui => vec![
                RefreshMechanism::FocusWindowRefresh {
                    app_name: "Codex".to_owned(),
                },
                RefreshMechanism::CliResumeSharedStore,
                RefreshMechanism::WorkspaceFileAndMcp,
            ],
            SessionSurface::Cli | SessionSurface::Unknown => vec![
                RefreshMechanism::CliResumeSharedStore,
                RefreshMechanism::WorkspaceFileAndMcp,
            ],
        };

        let display_title = if title.trim().is_empty() {
            truncate_preview(&preview, 60)
        } else {
            title.trim().to_owned()
        };

        let active_writer_detected = active_turns.contains(&id);
        let recommended_attach_mode = if active_writer_detected || surface == SessionSurface::Gui {
            SessionAttachMode::ForkNewSession
        } else {
            SessionAttachMode::ContinueInPlace
        };

        out.push(DiscoveredSession {
            adapter_kind: AdapterKind::Codex,
            capability_mode: AdapterCapabilityMode::Active,
            surface,
            active_writer_detected,
            supported_attach_modes: vec![
                SessionAttachMode::ContinueInPlace,
                SessionAttachMode::ForkNewSession,
            ],
            recommended_attach_mode,
            session_id: id,
            title: display_title,
            preview: truncate_preview(&preview, 160),
            workspace_path: (!cwd.trim().is_empty()).then(|| PathBuf::from(cwd)),
            git_branch: git_branch.filter(|b| !b.trim().is_empty()),
            model: model.filter(|m| !m.trim().is_empty()),
            updated_at: timestamp_from_epoch(sort_ts).unwrap_or_else(Utc::now),
            refresh_mechanisms,
        });
    }
    Ok(out)
}

/// A bound thread can be older than the recent list. Avoid loading titles or previews.
pub(crate) fn handoff_target(home: &Path, id: &str) -> Option<LocalHandoffTarget> {
    let codex = home.join(".codex");
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(codex.join("state_5.sqlite"), flags).ok()?;
    let cwd: String = conn
        .query_row(
            "SELECT cwd FROM threads WHERE id = ?1 AND archived = 0",
            [id],
            |row| row.get(0),
        )
        .ok()?;
    let workspace = PathBuf::from(cwd);
    if !workspace.is_absolute() {
        return None;
    }
    let writer_db = codex.join("sqlite/codex.db");
    let active_writer_detected = writer_db.try_exists().ok()?
        && Connection::open_with_flags(writer_db, flags)
            .ok()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM active_chat_turns WHERE thread_id = ?1)",
                [id],
                |row| row.get(0),
            )
            .ok()?;
    Some(LocalHandoffTarget {
        workspace,
        active_writer_detected,
    })
}

/// Returns true when a previously created `codex exec` thread carries GUI metadata but is still
/// hidden from the Desktop interactive thread index. Forking it through app-server promotes the
/// next runtime session to the real `vscode` source without rewriting Codex's database directly.
pub fn requires_gui_visible_fork(home_dir: &Path, session_id: &str) -> bool {
    let state_db = home_dir.join(".codex").join("state_5.sqlite");
    if !state_db.exists() {
        return false;
    }
    let Ok(conn) = Connection::open_with_flags(
        state_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    conn.query_row(
        "SELECT source, COALESCE(thread_source, '') FROM threads WHERE id = ?1",
        [session_id],
        |row| {
            let source: String = row.get(0)?;
            let thread_source: String = row.get(1)?;
            Ok(source == "exec" && thread_source.eq_ignore_ascii_case("vscode"))
        },
    )
    .unwrap_or(false)
}

fn classify_codex_surface(source: &str) -> SessionSurface {
    let lower = source.to_ascii_lowercase();
    if lower == "cli" || lower == "exec" {
        SessionSurface::Cli
    } else if lower.contains("vscode") || lower.contains("chatgpt") || lower.contains("atlas") {
        SessionSurface::Gui
    } else {
        SessionSurface::Unknown
    }
}

fn read_active_writer_threads(codex_db_path: &Path) -> HashSet<String> {
    let mut active = HashSet::new();
    if !codex_db_path.exists() {
        return active;
    }
    let Ok(conn) = Connection::open_with_flags(
        codex_db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return active;
    };
    let Ok(mut stmt) = conn.prepare("SELECT thread_id FROM active_chat_turns") else {
        return active;
    };
    if let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) {
        for id in rows.flatten() {
            active.insert(id);
        }
    }
    active
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn discovers_codex_gui_and_cli_threads_and_flags_active_writers()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let codex_dir = dir.path().join(".codex");
        fs::create_dir_all(codex_dir.join("sqlite"))?;

        let state_conn = Connection::open(codex_dir.join("state_5.sqlite"))?;
        state_conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                cwd TEXT NOT NULL,
                title TEXT NOT NULL,
                preview TEXT NOT NULL,
                source TEXT NOT NULL,
                git_branch TEXT,
                model TEXT,
                updated_at INTEGER NOT NULL,
                updated_at_ms INTEGER,
                archived INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO threads VALUES (
                'thr_gui_1', '/Users/dev/repo/Veon', 'WS reconnect jitter',
                'Client retries every 1s without Retry-After', '{\"custom\":\"chatgpt\"}',
                'feat/reconnect', 'gpt-5-codex', 1766650000, 1766650000000, 0
            );
            INSERT INTO threads VALUES (
                'thr_cli_2', '/Users/dev/repo/Veon', 'Cursor pagination',
                'Switch feed endpoint to next_cursor', 'cli',
                'main', 'gpt-5-codex', 1766640000, 1766640000000, 0
            );
            INSERT INTO threads VALUES (
                'thr_archived', '/Users/dev/repo/Veon', 'Old', 'Ignored', 'cli',
                'main', 'gpt-5-codex', 1766630000, 1766630000000, 1
            );",
        )?;
        drop(state_conn);

        let app_conn = Connection::open(codex_dir.join("sqlite").join("codex.db"))?;
        app_conn.execute_batch(
            "CREATE TABLE active_chat_turns (thread_id TEXT PRIMARY KEY);
             INSERT INTO active_chat_turns VALUES ('thr_gui_1');",
        )?;
        drop(app_conn);

        let found = discover_codex_sessions(dir.path(), 10)?;
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].session_id, "thr_gui_1");
        assert_eq!(found[0].surface, SessionSurface::Gui);
        assert!(found[0].active_writer_detected);
        assert!(
            found[0]
                .refresh_mechanisms
                .contains(&RefreshMechanism::FocusWindowRefresh {
                    app_name: "Codex".to_owned(),
                })
        );

        assert_eq!(found[1].session_id, "thr_cli_2");
        assert_eq!(found[1].surface, SessionSurface::Cli);
        assert!(!found[1].active_writer_detected);
        let update_conn = Connection::open(codex_dir.join("state_5.sqlite"))?;
        update_conn.execute("ALTER TABLE threads ADD COLUMN thread_source TEXT", [])?;
        update_conn.execute(
            "UPDATE threads SET source = 'exec', thread_source = 'vscode' WHERE id = 'thr_cli_2'",
            [],
        )?;
        assert!(requires_gui_visible_fork(dir.path(), "thr_cli_2"));
        Ok(())
    }
}
