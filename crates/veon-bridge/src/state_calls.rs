use std::collections::HashMap;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::params;
use veon_protocol::{AdapterKind, UserId};

use crate::error::BridgeError;
use crate::state::LocalStateStore;

impl LocalStateStore {
    /// Lists locally stored contact aliases for a given Veon server (never synced to server).
    pub fn list_contact_aliases(
        &self,
        server_url: &str,
    ) -> Result<HashMap<UserId, Vec<String>>, BridgeError> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT target_user_id, aliases_json FROM contact_aliases WHERE server_url = ?1",
            )
            .map_err(|e| BridgeError::Internal(format!("prepare contact aliases failed: {e}")))?;
        let mut rows = stmt
            .query(params![normalize_server(server_url)])
            .map_err(|e| BridgeError::Internal(format!("query contact aliases failed: {e}")))?;
        let mut map = HashMap::new();
        while let Some(row) = rows
            .next()
            .map_err(|e| BridgeError::Internal(format!("read contact alias row failed: {e}")))?
        {
            let id_raw: String = row
                .get(0)
                .map_err(|e| BridgeError::Internal(format!("read alias user id failed: {e}")))?;
            let json_raw: String = row
                .get(1)
                .map_err(|e| BridgeError::Internal(format!("read alias json failed: {e}")))?;
            if let (Ok(user_id), Ok(aliases)) = (
                id_raw.parse::<UserId>(),
                serde_json::from_str::<Vec<String>>(&json_raw),
            ) {
                map.insert(user_id, aliases);
            }
        }
        Ok(map)
    }

    /// Saves or clears local aliases for a teammate on a server.
    pub fn save_contact_aliases(
        &self,
        server_url: &str,
        target_user_id: UserId,
        aliases: &[String],
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        let cleaned: Vec<String> = aliases
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .take(12)
            .collect();
        let server = normalize_server(server_url);
        if cleaned.is_empty() {
            conn.execute(
                "DELETE FROM contact_aliases WHERE server_url = ?1 AND target_user_id = ?2",
                params![server, target_user_id.to_string()],
            )
            .map_err(|e| BridgeError::Internal(format!("delete contact alias failed: {e}")))?;
            return Ok(());
        }
        let json = serde_json::to_string(&cleaned)
            .map_err(|e| BridgeError::Internal(format!("encode contact aliases failed: {e}")))?;
        conn.execute(
            "INSERT INTO contact_aliases (server_url, target_user_id, aliases_json, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(server_url, target_user_id) DO UPDATE SET
                 aliases_json = excluded.aliases_json,
                 updated_at = excluded.updated_at",
            params![
                server,
                target_user_id.to_string(),
                json,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|e| BridgeError::Internal(format!("save contact aliases failed: {e}")))?;
        Ok(())
    }

    /// Records a workspace + adapter chosen when collaborating with `peer_user_id`.
    pub fn record_collab_session(
        &self,
        server_url: &str,
        peer_user_id: UserId,
        workspace_root: &Path,
        adapter_kind: AdapterKind,
    ) -> Result<(), BridgeError> {
        let conn = self.connect()?;
        let adapter_raw = serde_json::to_string(&adapter_kind)
            .map_err(|e| BridgeError::Internal(format!("encode adapter kind failed: {e}")))?;
        let ws_raw = workspace_root.to_string_lossy().to_string();
        conn.execute(
            "INSERT INTO collab_session_history
                 (server_url, peer_user_id, workspace_root, adapter_kind, used_count, last_used_at)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)
             ON CONFLICT(server_url, peer_user_id, workspace_root, adapter_kind) DO UPDATE SET
                 used_count = collab_session_history.used_count + 1,
                 last_used_at = excluded.last_used_at",
            params![
                normalize_server(server_url),
                peer_user_id.to_string(),
                ws_raw,
                adapter_raw,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|e| BridgeError::Internal(format!("record collab session failed: {e}")))?;
        Ok(())
    }

    /// Lists local workspaces previously used with a specific teammate.
    pub fn list_peer_workspaces(
        &self,
        server_url: &str,
        peer_user_id: UserId,
    ) -> Result<Vec<PathBuf>, BridgeError> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT workspace_root FROM collab_session_history
                 WHERE server_url = ?1 AND peer_user_id = ?2
                 ORDER BY used_count DESC, last_used_at DESC
                 LIMIT 8",
            )
            .map_err(|e| BridgeError::Internal(format!("prepare peer workspaces failed: {e}")))?;
        let mut rows = stmt
            .query(params![
                normalize_server(server_url),
                peer_user_id.to_string()
            ])
            .map_err(|e| BridgeError::Internal(format!("query peer workspaces failed: {e}")))?;
        let mut out = Vec::new();
        while let Some(row) = rows
            .next()
            .map_err(|e| BridgeError::Internal(format!("read peer workspace failed: {e}")))?
        {
            let ws: String = row
                .get(0)
                .map_err(|e| BridgeError::Internal(format!("read workspace col failed: {e}")))?;
            out.push(PathBuf::from(ws));
        }
        Ok(out)
    }

    /// Returns the most frequently used local adapter kind for this server, if any.
    pub fn preferred_adapter(&self, server_url: &str) -> Result<Option<AdapterKind>, BridgeError> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT adapter_kind, SUM(used_count) AS total
                 FROM collab_session_history
                 WHERE server_url = ?1
                 GROUP BY adapter_kind
                 ORDER BY total DESC
                 LIMIT 1",
            )
            .map_err(|e| BridgeError::Internal(format!("prepare preferred adapter failed: {e}")))?;
        let mut rows = stmt
            .query(params![normalize_server(server_url)])
            .map_err(|e| BridgeError::Internal(format!("query preferred adapter failed: {e}")))?;
        if let Some(row) = rows
            .next()
            .map_err(|e| BridgeError::Internal(format!("read preferred adapter failed: {e}")))?
        {
            let raw: String = row
                .get(0)
                .map_err(|e| BridgeError::Internal(format!("read adapter col failed: {e}")))?;
            return Ok(serde_json::from_str::<AdapterKind>(&raw).ok());
        }
        Ok(None)
    }
}

fn normalize_server(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn persists_local_aliases_and_collab_session_preferences() -> Result<(), BridgeError> {
        let dir = tempdir()?;
        let store = LocalStateStore::open(dir.path().join("bridge.db"))?;
        let peer = UserId::new();
        let server = "http://127.0.0.1:8787/";

        store.save_contact_aliases(
            server,
            peer,
            &["小周".to_owned(), "客户端".to_owned(), " ".to_owned()],
        )?;
        let aliases = store.list_contact_aliases("http://127.0.0.1:8787")?;
        assert_eq!(
            aliases.get(&peer),
            Some(&vec!["小周".to_owned(), "客户端".to_owned()])
        );

        let ws = PathBuf::from("/tmp/mobile-app");
        store.record_collab_session(server, peer, &ws, AdapterKind::ClaudeCode)?;
        store.record_collab_session(server, peer, &ws, AdapterKind::ClaudeCode)?;
        assert_eq!(store.list_peer_workspaces(server, peer)?, vec![ws]);
        assert_eq!(
            store.preferred_adapter(server)?,
            Some(AdapterKind::ClaudeCode)
        );
        Ok(())
    }
}
