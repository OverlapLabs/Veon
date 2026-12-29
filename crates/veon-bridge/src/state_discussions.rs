use rusqlite::params;
use veon_protocol::{RoomId, ipc::IpcRoomTarget};

use crate::{BridgeError, LocalStateStore};

impl LocalStateStore {
    // Store opaque IDs only. Sharing a working directory or a teammate is not a binding.
    pub fn remember_discussion(
        &self,
        account: &str,
        session_id: &str,
        room_id: RoomId,
    ) -> Result<(), BridgeError> {
        let session = valid_session(session_id)?;
        self.connect()?.execute(
            "INSERT OR IGNORE INTO discussion_origins(account, session_id, room_id) VALUES (?1, ?2, ?3)",
            params![account, session, room_id.to_string()],
        ).map_err(|e| db_error(&e))?;
        Ok(())
    }

    pub fn resolve_discussion(
        &self,
        account: &str,
        target: &IpcRoomTarget,
    ) -> Result<RoomId, BridgeError> {
        if let Some(id) = target.room_id {
            return Ok(id);
        }
        let session = valid_session(target.session_id.as_deref().unwrap_or_default())?;
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT room_id FROM discussion_origins WHERE account=?1 AND session_id=?2 ORDER BY room_id LIMIT 12",
        ).map_err(|e| db_error(&e))?;
        let rows = stmt
            .query_map(params![account, session], |row| row.get::<_, String>(0))
            .map_err(|e| db_error(&e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_error(&e))?;
        match rows.as_slice() {
            [one] => one
                .parse()
                .map_err(|_| BridgeError::Internal("本机关联记录无效，请明确 room_id".into())),
            [] => Err(BridgeError::Internal(
                "当前会话没有关联讨论，请明确 room_id".into(),
            )),
            _ => Err(BridgeError::Internal(format!(
                "当前会话有多个讨论，请选择 room_id（{}）",
                rows.join("、")
            ))),
        }
    }
}

fn valid_session(id: &str) -> Result<&str, BridgeError> {
    let id = id.trim();
    if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
        return Err(BridgeError::Internal(
            "请提供具体的 room_id 或原会话 session_id".into(),
        ));
    }
    Ok(id)
}

fn db_error(error: &rusqlite::Error) -> BridgeError {
    BridgeError::Internal(format!("无法访问本机讨论关联记录（{error}）"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_only_one_unambiguous_room_per_origin_and_account() -> Result<(), BridgeError> {
        let id = RoomId::new();
        let path = std::env::temp_dir().join(format!("veon-origin-{id}.db"));
        let store = LocalStateStore::open(path.clone())?;
        let mut target = IpcRoomTarget {
            room_id: None,
            session_id: Some("123".to_owned()),
        };
        assert!(store.remember_discussion("a", " ", id).is_err());
        store.remember_discussion("a", "123", id)?;
        store.remember_discussion("a", "123", id)?;
        store.remember_discussion("a", "456", RoomId::new())?;
        let reopened = LocalStateStore::open(path.clone())?;
        assert_eq!(reopened.resolve_discussion("a", &target)?, id);
        assert!(reopened.resolve_discussion("b", &target).is_err());
        reopened.remember_discussion("a", "123", RoomId::new())?;
        assert!(reopened.resolve_discussion("a", &target).is_err());
        target.room_id = Some(id);
        assert_eq!(reopened.resolve_discussion("a", &target)?, id);
        std::fs::remove_file(path)?;
        Ok(())
    }
}
