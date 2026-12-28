use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use veon_protocol::AdapterKind;

use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::l0_summary::L0SummarySource;
use crate::state::{LocalStateStore, adapter_kind_str};

const MAX_CACHED_L0_DRAFTS: usize = 120;

impl LocalStateStore {
    /// Returns a cached scrubbed agent L0 draft only when the local session's `updated_at`
    /// timestamp still matches the cached version.
    pub fn get_cached_l0_draft(
        &self,
        kind: AdapterKind,
        session_id: &str,
        expected_updated_at: &str,
    ) -> Result<Option<ContextPacketDraft>, BridgeError> {
        let conn = self.connect()?;
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT session_updated_at, draft_json
                 FROM l0_draft_cache
                 WHERE adapter_kind = ?1 AND session_id = ?2",
                params![adapter_kind_str(kind), session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|err| BridgeError::Internal(format!("read l0 draft cache failed: {err}")))?;

        let Some((cached_updated_at, draft_json)) = row else {
            return Ok(None);
        };
        if cached_updated_at != expected_updated_at {
            return Ok(None);
        }
        let Ok(mut draft) = serde_json::from_str::<ContextPacketDraft>(&draft_json) else {
            return Ok(None);
        };
        draft.summary_source = L0SummarySource::CachedAgentSummary;
        Ok(Some(draft))
    }

    /// Persists a scrubbed agent L0 draft keyed by `(adapter_kind, session_id)` and session
    /// `updated_at`, evicting oldest cached entries past `MAX_CACHED_L0_DRAFTS`.
    pub fn put_cached_l0_draft(
        &self,
        kind: AdapterKind,
        session_id: &str,
        session_updated_at: &str,
        draft: &ContextPacketDraft,
    ) -> Result<(), BridgeError> {
        let draft_json = serde_json::to_string(draft).map_err(|err| {
            BridgeError::Internal(format!("serialize cached l0 draft failed: {err}"))
        })?;
        let conn = self.connect()?;
        conn.execute(
            "INSERT OR REPLACE INTO l0_draft_cache
                (adapter_kind, session_id, session_updated_at, draft_json, cached_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                adapter_kind_str(kind),
                session_id,
                session_updated_at,
                draft_json,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(|err| BridgeError::Internal(format!("write l0 draft cache failed: {err}")))?;

        let keep = i64::try_from(MAX_CACHED_L0_DRAFTS).unwrap_or(120);
        let _ = conn.execute(
            "DELETE FROM l0_draft_cache
             WHERE rowid NOT IN (
                 SELECT rowid FROM l0_draft_cache
                 ORDER BY cached_at DESC
                 LIMIT ?1
             )",
            params![keep],
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_draft(session_id: &str, summary: &str) -> ContextPacketDraft {
        ContextPacketDraft {
            session_id: session_id.to_owned(),
            summary: summary.to_owned(),
            goal: "Align pagination".to_owned(),
            findings: vec!["Cursor index added".to_owned()],
            contracts: vec!["next_cursor nullable".to_owned()],
            rejected_options: vec!["Offset — duplicates".to_owned()],
            open_questions: vec!["Empty string or null?".to_owned()],
            assumptions: vec![],
            files: vec!["src/feed.rs".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("main".to_owned()),
            repo_identifier: None,
            head_commit: Some("abc123456789".to_owned()),
            dirty_files: vec![],
            source_session_updated_at: Some(Utc::now()),
            summary_source: L0SummarySource::AgentSelfSummary,
            captured_at: Utc::now(),
            redactions: vec![],
        }
    }

    #[test]
    fn caches_l0_draft_by_session_timestamp_and_invalidates_on_update()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let store = LocalStateStore::open(dir.path().join("bridge.db"))?;
        let draft = sample_draft("thr_1", "Cursor API ready");

        store.put_cached_l0_draft(AdapterKind::Codex, "thr_1", "2026-12-28T01:00:00Z", &draft)?;
        let hit = store.get_cached_l0_draft(AdapterKind::Codex, "thr_1", "2026-12-28T01:00:00Z")?;
        let hit = hit.ok_or("expected cache hit")?;
        assert_eq!(hit.summary, "Cursor API ready");
        assert_eq!(hit.summary_source, L0SummarySource::CachedAgentSummary);
        assert_eq!(hit.rejected_options, vec!["Offset — duplicates"]);

        // Once the local session progresses (updated_at changes), the cache must miss.
        let miss =
            store.get_cached_l0_draft(AdapterKind::Codex, "thr_1", "2026-12-28T01:05:00Z")?;
        assert!(miss.is_none());
        Ok(())
    }
}
