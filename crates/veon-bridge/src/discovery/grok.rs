//! Read the two local indexes only. Never load transcripts, prompt logs or session blobs.
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use uuid::Uuid;
use veon_protocol::{AdapterCapabilityMode, AdapterKind, SessionAttachMode};

use super::{parse_flexible_timestamp, session_name};
use crate::adapter::LocalHandoffTarget;
use crate::session::{DiscoveredSession, RefreshMechanism, SessionSurface};

pub(crate) const WINDOW_PREFIX: &str = "window-";

pub(crate) fn session_uuid(raw: &str) -> Option<Uuid> {
    let id = Uuid::parse_str(raw).ok()?;
    raw.eq_ignore_ascii_case(&id.to_string()).then_some(id)
}

fn directories(root: &Path) -> impl Iterator<Item = PathBuf> + use<> {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
}

fn metadata(path: &Path) -> Option<Value> {
    let stat = path.symlink_metadata().ok()?;
    if !stat.is_file() || stat.len() > 2 * 1024 * 1024 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn workspace_for_window(db: &Connection, id: &str) -> Option<PathBuf> {
    let key = format!("agentHostDaemon:execConfig:{id}");
    let raw: String = db
        .query_row("SELECT value FROM ItemTable WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .ok()?;
    let data: Value = serde_json::from_str(&raw).ok()?;
    // projectDir may be Grok's own internal folder. Only use one explicit workspace.
    let [path] = data["workspacePaths"].as_array()?.as_slice() else {
        return None;
    };
    let path = PathBuf::from(path.as_str()?);
    path.is_absolute().then_some(path)
}

fn session(
    path: &Path,
    surface: SessionSurface,
    db: Option<&Connection>,
) -> Option<DiscoveredSession> {
    let id = path.file_name()?.to_str()?;
    session_uuid(id)?;
    let window = surface == SessionSurface::Gui;
    let data = metadata(&path.join(if window { "meta.json" } else { "summary.json" }))?;
    if data["isArchived"] == true || data["is_archived"] == true || data["archived"] == true {
        return None;
    }
    let info = &data["info"];
    let stored = if window {
        data.get("sessionId")
    } else {
        info.get("session_id")
            .or_else(|| info.get("sessionId"))
            .or_else(|| info.get("id"))
    };
    if stored.is_some_and(|s| s != id) || (window && stored.is_none()) {
        return None;
    }
    let workspace_path = if window {
        db.and_then(|db| workspace_for_window(db, id))
    } else {
        info.get("cwd")
            .or_else(|| info.get("working_directory"))
            .or_else(|| info.get("workingDirectory"))
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let updated = if window {
        &data["updatedAtMs"]
    } else {
        &data["updated_at"]
    };
    let updated_at = updated
        .as_str()
        .and_then(parse_flexible_timestamp)
        .or_else(|| {
            updated
                .as_i64()
                .and_then(|n| parse_flexible_timestamp(&n.to_string()))
        })
        .or_else(|| {
            path.metadata()
                .ok()?
                .modified()
                .ok()
                .map(DateTime::<Utc>::from)
        })?;
    let raw = data["title"]
        .as_str()
        .or_else(|| data["generated_title"].as_str())
        .unwrap_or_default();
    let name = session_name(raw, id);
    let mut modes = vec![SessionAttachMode::ForkNewSession];
    let mut refresh = vec![RefreshMechanism::WorkspaceFileAndMcp];
    if !window {
        modes.push(SessionAttachMode::ContinueInPlace);
        refresh.push(RefreshMechanism::CliResumeSharedStore);
    }
    Some(DiscoveredSession {
        adapter_kind: AdapterKind::GrokBuild,
        capability_mode: AdapterCapabilityMode::Active,
        surface,
        // Namespacing prevents a desktop UUID ever being passed to CLI --resume.
        session_id: if window {
            format!("{WINDOW_PREFIX}{id}")
        } else {
            id.to_owned()
        },
        title: name.clone().unwrap_or_else(|| "Grok Build".into()),
        name,
        preview: String::new(),
        workspace_path,
        git_branch: None,
        model: None,
        updated_at,
        active_writer_detected: false,
        supported_attach_modes: modes,
        recommended_attach_mode: SessionAttachMode::ForkNewSession,
        refresh_mechanisms: refresh,
    })
}

pub fn discover_grok_sessions(home: &Path, limit: usize) -> Vec<DiscoveredSession> {
    let root = home.join(".grok");
    let daemon = root.join("agent-host-daemon");
    let db =
        Connection::open_with_flags(daemon.join("data.sqlite"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok();
    let mut sessions: Vec<_> = directories(&daemon.join("sessions"))
        .filter_map(|dir| session(&dir, SessionSurface::Gui, db.as_ref()))
        .chain(
            directories(&root.join("sessions"))
                .flat_map(|dir| directories(&dir))
                .filter_map(|dir| session(&dir, SessionSurface::Cli, None)),
        )
        .collect();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    sessions.truncate(limit);
    sessions
}

pub(crate) fn handoff_target(home: &Path, id: &str) -> Option<LocalHandoffTarget> {
    session_uuid(id)?;
    let mut found = directories(&home.join(".grok/sessions"))
        .flat_map(|dir| directories(&dir))
        .filter(|dir| dir.file_name().and_then(|v| v.to_str()) == Some(id))
        .filter_map(|dir| session(&dir, SessionSurface::Cli, None));
    let target = found.next()?;
    if found.next().is_some() {
        return None;
    }
    Some(LocalHandoffTarget {
        workspace: target.workspace_path?,
        active_writer_detected: target.active_writer_detected,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_separate_metadata_indexes_without_transcripts()
    -> Result<(), Box<dyn std::error::Error>> {
        let tmp = tempfile::tempdir()?;
        let home = tmp.path();
        let daemon = home.join(".grok/agent-host-daemon");
        let id = Uuid::now_v7().to_string();
        let window = daemon.join("sessions").join(&id);
        let cli = home.join(".grok/sessions/encoded").join(&id);
        fs::create_dir_all(&window)?;
        fs::create_dir_all(&cli)?;
        let db = Connection::open(daemon.join("data.sqlite"))?;
        db.execute_batch("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)")?;
        fs::write(
            window.join("meta.json"),
            json!({"sessionId":id,"title":"Window","updatedAtMs":1_740_000_000_000_i64})
                .to_string(),
        )?;
        let summary=json!({"info":{"session_id":id,"cwd":home},"generated_title":"Terminal","updated_at":"2026-02-10T10:30:00Z","session_summary":"PRIVATE"}).to_string();
        fs::write(cli.join("summary.json"), &summary)?;
        fs::write(cli.join("updates.jsonl"), "PRIVATE")?;
        let list = discover_grok_sessions(home, 10);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].session_id, id);
        assert_eq!(list[0].title, "Terminal");
        assert_eq!(list[1].session_id, format!("window-{id}"));
        assert_eq!(list[1].workspace_path, None);
        assert!(!serde_json::to_string(&list)?.contains("PRIVATE"));
        assert!(handoff_target(home, &list[1].session_id).is_none());
        assert!(handoff_target(home, &id).is_some());
        db.execute(
            "INSERT INTO ItemTable VALUES (?1,?2)",
            [
                format!("agentHostDaemon:execConfig:{id}"),
                json!({"workspacePaths":[home]}).to_string(),
            ],
        )?;
        assert_eq!(
            discover_grok_sessions(home, 2)[1].workspace_path.as_deref(),
            Some(home)
        );
        fs::write(
            window.join("meta.json"),
            json!({"sessionId":id,"isArchived":true}).to_string(),
        )?;
        assert_eq!(discover_grok_sessions(home, 10).len(), 1);
        let other = home.join(".grok/sessions/duplicate").join(&id);
        fs::create_dir_all(&other)?;
        fs::write(other.join("summary.json"), summary)?;
        assert!(handoff_target(home, &id).is_none());
        fs::write(window.join("meta.json"), r#"{"sessionId":"different"}"#)?;
        fs::write(other.join("summary.json"), "broken")?;
        assert_eq!(discover_grok_sessions(home, 10).len(), 1);
        Ok(())
    }
}
