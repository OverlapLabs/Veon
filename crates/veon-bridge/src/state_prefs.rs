use std::path::{Path, PathBuf};

use rusqlite::{OptionalExtension, params};
use veon_protocol::{AdapterKind, RoomId};

use crate::error::BridgeError;
use crate::state::{LocalStateStore, adapter_kind_str};

impl LocalStateStore {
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
