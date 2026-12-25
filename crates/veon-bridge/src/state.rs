use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use veon_protocol::{DeviceId, ParticipantId, RoomId};

use crate::error::BridgeError;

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
        Ok(())
    }
}
