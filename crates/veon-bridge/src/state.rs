use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use veon_protocol::{AdapterKind, DeviceId, ParticipantId, RoomId};

use crate::error::BridgeError;

/// Local `(room_id, participant_id)` adapter + workspace binding persisted in `~/.veon/bridge.db`
/// so desktop restarts and reconnects automatically resume handling `TurnStart` and `DecisionSync`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedParticipantBinding {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub adapter_kind: AdapterKind,
    pub workspace_root: PathBuf,
}

/// Persistent local state stored in `~/.veon/bridge.db` (never synced to the cloud).
///
/// Tracks:
/// - Stable `DeviceId` so reconnecting desktop/daemon instances keep one identity.
/// - Forked/shadow local CLI session IDs keyed by `(room_id, participant_id)` so multi-turn
///   Antigravity GUI forks automatically `--resume` the same shadow CLI thread across turns.
/// - Per-room `last_seq` cursors for lossless incremental WebSocket catch-up after reconnect.
#[derive(Debug, Clone)]
pub struct LocalStateStore {
    db_path: PathBuf,
}

impl LocalStateStore {
    pub fn open_default() -> Result<Self, BridgeError> {
        let home = dirs::home_dir()
            .ok_or_else(|| BridgeError::Internal("unable to resolve home directory".to_owned()))?;
        Self::open(home.join(".veon").join("bridge.db"))
    }

    pub fn open(db_path: PathBuf) -> Result<Self, BridgeError> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let store = Self { db_path };
        store.init_schema()?;
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.db_path
    }

    fn connect(&self) -> Result<Connection, BridgeError> {
        let conn = Connection::open(&self.db_path)
            .map_err(|err| BridgeError::Internal(format!("open local bridge db failed: {err}")))?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|err| BridgeError::Internal(format!("set WAL mode failed: {err}")))?;
        Ok(conn)
    }

    fn init_schema(&self) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS bridge_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS room_cursors (
                room_id TEXT PRIMARY KEY,
                last_seq INTEGER NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runtime_session_bindings (
                room_id TEXT NOT NULL,
                participant_id TEXT NOT NULL,
                runtime_session_id TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (room_id, participant_id)
            );
            CREATE TABLE IF NOT EXISTS participant_bindings (
                room_id TEXT NOT NULL,
                participant_id TEXT NOT NULL,
                adapter_kind TEXT NOT NULL,
                workspace_root TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (room_id, participant_id)
            );",
        )
        .map_err(|err| BridgeError::Internal(format!("init local bridge schema failed: {err}")))?;
        Ok(())
    }

    /// Returns the persisted stable `DeviceId`, creating and saving one on first launch.
    pub fn get_or_create_device_id(&self) -> Result<DeviceId, BridgeError> {
        let conn = self.connect()?;
        let existing: Option<String> = conn
            .query_row(
                "SELECT value FROM bridge_meta WHERE key = 'device_id'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| BridgeError::Internal(format!("read device_id failed: {err}")))?;

        if let Some(raw) = existing
            && let Ok(parsed) = raw.parse::<DeviceId>()
        {
            return Ok(parsed);
        }

        let created = DeviceId::new();
        conn.execute(
            "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES ('device_id', ?1)",
            params![created.to_string()],
        )
        .map_err(|err| BridgeError::Internal(format!("save device_id failed: {err}")))?;
        Ok(created)
    }

    /// Records the last seen authoritative message `seq` for a room (monotonically increasing).
    pub fn update_room_cursor(&self, room_id: RoomId, seq: i64) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute(
            "INSERT INTO room_cursors (room_id, last_seq, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(room_id) DO UPDATE SET
                last_seq = MAX(room_cursors.last_seq, excluded.last_seq),
                updated_at = excluded.updated_at",
            params![room_id.to_string(), seq, Utc::now().to_rfc3339()],
        )
        .map_err(|err| BridgeError::Internal(format!("update room cursor failed: {err}")))?;
        Ok(())
    }

    pub fn get_room_cursor(&self, room_id: RoomId) -> Result<Option<i64>, BridgeError> {
        let conn = self.connect()?;
        conn.query_row(
            "SELECT last_seq FROM room_cursors WHERE room_id = ?1",
            params![room_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| BridgeError::Internal(format!("read room cursor failed: {err}")))
    }

    /// Saves the runtime CLI/forked session ID bound to `(room_id, participant_id)` so subsequent
    /// turns resume the same hot forked conversation.
    pub fn set_runtime_session_id(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
        runtime_session_id: &str,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute(
            "INSERT OR REPLACE INTO runtime_session_bindings
                (room_id, participant_id, runtime_session_id, updated_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                room_id.to_string(),
                participant_id.to_string(),
                runtime_session_id,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|err| {
            BridgeError::Internal(format!("save runtime session binding failed: {err}"))
        })?;
        Ok(())
    }

    pub fn get_runtime_session_id(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Result<Option<String>, BridgeError> {
        let conn = self.connect()?;
        conn.query_row(
            "SELECT runtime_session_id FROM runtime_session_bindings
             WHERE room_id = ?1 AND participant_id = ?2",
            params![room_id.to_string(), participant_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| BridgeError::Internal(format!("read runtime session binding failed: {err}")))
    }

    pub fn clear_runtime_session_id(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute(
            "DELETE FROM runtime_session_bindings WHERE room_id = ?1 AND participant_id = ?2",
            params![room_id.to_string(), participant_id.to_string()],
        )
        .map_err(|err| {
            BridgeError::Internal(format!("delete runtime session binding failed: {err}"))
        })?;
        Ok(())
    }

    pub fn save_participant_binding(
        &self,
        binding: &PersistedParticipantBinding,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute(
            "INSERT OR REPLACE INTO participant_bindings
                (room_id, participant_id, adapter_kind, workspace_root, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                binding.room_id.to_string(),
                binding.participant_id.to_string(),
                adapter_kind_str(binding.adapter_kind),
                binding.workspace_root.to_string_lossy().as_ref(),
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|err| BridgeError::Internal(format!("save participant binding failed: {err}")))?;
        Ok(())
    }

    pub fn delete_participant_binding(
        &self,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        conn.execute(
            "DELETE FROM participant_bindings WHERE room_id = ?1 AND participant_id = ?2",
            params![room_id.to_string(), participant_id.to_string()],
        )
        .map_err(|err| {
            BridgeError::Internal(format!("delete participant binding failed: {err}"))
        })?;
        Ok(())
    }

    pub fn list_participant_bindings(
        &self,
    ) -> Result<Vec<PersistedParticipantBinding>, BridgeError> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT room_id, participant_id, adapter_kind, workspace_root
                 FROM participant_bindings
                 ORDER BY updated_at DESC",
            )
            .map_err(|err| {
                BridgeError::Internal(format!("prepare list participant bindings failed: {err}"))
            })?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|err| {
                BridgeError::Internal(format!("query participant bindings failed: {err}"))
            })?;

        let mut bindings = Vec::new();
        for item in rows {
            let (raw_room, raw_participant, raw_adapter, raw_workspace) = item.map_err(|err| {
                BridgeError::Internal(format!("decode participant binding row failed: {err}"))
            })?;
            let (Ok(room_id), Ok(participant_id), Some(adapter_kind)) = (
                raw_room.parse::<RoomId>(),
                raw_participant.parse::<ParticipantId>(),
                parse_adapter_kind(&raw_adapter),
            ) else {
                continue;
            };
            bindings.push(PersistedParticipantBinding {
                room_id,
                participant_id,
                adapter_kind,
                workspace_root: PathBuf::from(raw_workspace),
            });
        }
        Ok(bindings)
    }

    /// Saves a user-configured CLI executable path override for `kind` in `bridge_meta`.
    pub fn set_adapter_cli_path(&self, kind: AdapterKind, path: &Path) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        let key = format!("cli_path:{}", adapter_kind_str(kind));
        conn.execute(
            "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES (?1, ?2)",
            params![key, path.to_string_lossy().as_ref()],
        )
        .map_err(|err| BridgeError::Internal(format!("save adapter cli path failed: {err}")))?;
        Ok(())
    }

    pub fn get_adapter_cli_path(&self, kind: AdapterKind) -> Result<Option<PathBuf>, BridgeError> {
        let conn = self.connect()?;
        let key = format!("cli_path:{}", adapter_kind_str(kind));
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM bridge_meta WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| BridgeError::Internal(format!("read adapter cli path failed: {err}")))?;
        Ok(raw
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from))
    }

    pub fn clear_adapter_cli_path(&self, kind: AdapterKind) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        let key = format!("cli_path:{}", adapter_kind_str(kind));
        conn.execute("DELETE FROM bridge_meta WHERE key = ?1", params![key])
            .map_err(|err| {
                BridgeError::Internal(format!("clear adapter cli path failed: {err}"))
            })?;
        Ok(())
    }

    /// Saves whether a trusted room automatically writes local decision projections upon confirm.
    pub fn set_room_auto_writeback(
        &self,
        room_id: RoomId,
        enabled: bool,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        let key = format!("room_auto_writeback:{room_id}");
        conn.execute(
            "INSERT OR REPLACE INTO bridge_meta (key, value) VALUES (?1, ?2)",
            params![key, if enabled { "true" } else { "false" }],
        )
        .map_err(|err| {
            BridgeError::Internal(format!("save room auto writeback preference failed: {err}"))
        })?;
        Ok(())
    }

    pub fn get_room_auto_writeback(&self, room_id: RoomId) -> Result<Option<bool>, BridgeError> {
        let conn = self.connect()?;
        let key = format!("room_auto_writeback:{room_id}");
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM bridge_meta WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| {
                BridgeError::Internal(format!("read room auto writeback preference failed: {err}"))
            })?;
        Ok(raw.map(|v| v.trim() == "true"))
    }
}

const fn adapter_kind_str(kind: AdapterKind) -> &'static str {
    match kind {
        AdapterKind::ClaudeCode => "claude_code",
        AdapterKind::Codex => "codex",
        AdapterKind::Cursor => "cursor",
        AdapterKind::Antigravity => "antigravity",
        AdapterKind::OpenCode => "open_code",
        AdapterKind::Custom => "custom",
    }
}

fn parse_adapter_kind(raw: &str) -> Option<AdapterKind> {
    match raw {
        "claude_code" => Some(AdapterKind::ClaudeCode),
        "codex" => Some(AdapterKind::Codex),
        "cursor" => Some(AdapterKind::Cursor),
        "antigravity" => Some(AdapterKind::Antigravity),
        "open_code" => Some(AdapterKind::OpenCode),
        "custom" => Some(AdapterKind::Custom),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_stable_device_id_monotonic_cursors_and_fork_bindings()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let db_path = dir.path().join("bridge.db");

        let store = LocalStateStore::open(db_path.clone())?;
        let device_1 = store.get_or_create_device_id()?;
        let store_reopened = LocalStateStore::open(db_path)?;
        let device_2 = store_reopened.get_or_create_device_id()?;
        assert_eq!(device_1, device_2);

        let room = RoomId::new();
        assert_eq!(store_reopened.get_room_cursor(room)?, None);
        store_reopened.update_room_cursor(room, 5)?;
        store_reopened.update_room_cursor(room, 3)?;
        assert_eq!(store_reopened.get_room_cursor(room)?, Some(5));
        store_reopened.update_room_cursor(room, 9)?;
        assert_eq!(store_reopened.get_room_cursor(room)?, Some(9));

        let participant = ParticipantId::new();
        assert_eq!(
            store_reopened.get_runtime_session_id(room, participant)?,
            None
        );
        store_reopened.set_runtime_session_id(room, participant, "agy-fork-777")?;
        assert_eq!(
            store_reopened
                .get_runtime_session_id(room, participant)?
                .as_deref(),
            Some("agy-fork-777")
        );
        store_reopened.clear_runtime_session_id(room, participant)?;
        assert_eq!(
            store_reopened.get_runtime_session_id(room, participant)?,
            None
        );

        let persisted = PersistedParticipantBinding {
            room_id: room,
            participant_id: participant,
            adapter_kind: AdapterKind::Antigravity,
            workspace_root: PathBuf::from("/tmp/veon-repo"),
        };
        store_reopened.save_participant_binding(&persisted)?;
        assert_eq!(store_reopened.list_participant_bindings()?, vec![persisted]);
        store_reopened.delete_participant_binding(room, participant)?;
        assert_eq!(store_reopened.list_participant_bindings()?, Vec::new());

        let cli_path = PathBuf::from("/Users/test/.local/bin/agy");
        store_reopened.set_adapter_cli_path(AdapterKind::Antigravity, &cli_path)?;
        assert_eq!(
            store_reopened.get_adapter_cli_path(AdapterKind::Antigravity)?,
            Some(cli_path)
        );
        store_reopened.clear_adapter_cli_path(AdapterKind::Antigravity)?;
        assert_eq!(
            store_reopened.get_adapter_cli_path(AdapterKind::Antigravity)?,
            None
        );
        Ok(())
    }
}
