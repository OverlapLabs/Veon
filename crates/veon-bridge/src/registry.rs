use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use tracing::warn;
use veon_protocol::AdapterKind;

use crate::adapter::{AdapterCliStatus, AgentAdapter};
use crate::discovery::DiscoveryConfig;
use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::l0_summary::{L0ExtractionMode, refresh_draft_layer1_git};
use crate::runners::{
    AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter, GrokBuildAdapter, GrokSdkAccess,
};
use crate::session::DiscoveredSession;
use crate::state::LocalStateStore;

/// Open-Closed registry for local AI agent adapters.
///
/// Adding support for a new tool (e.g. Cursor or `OpenCode`) requires only implementing
/// `AgentAdapter` and calling `register(...)` without modifying discovery, daemon, or UI wiring.
#[derive(Clone, Default)]
pub struct AdapterRegistry {
    adapters: HashMap<AdapterKind, Arc<dyn AgentAdapter>>,
    grok_sdk: GrokSdkAccess,
}

impl AdapterRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_system() -> Result<Self, BridgeError> {
        let cfg = DiscoveryConfig::from_system()?;
        Ok(Self::with_default_adapters(cfg.home_dir))
    }

    pub fn with_default_adapters(home_dir: PathBuf) -> Self {
        let mut registry = Self {
            grok_sdk: GrokSdkAccess::with_home(&home_dir),
            ..Self::new()
        };
        registry.register(Arc::new(AntigravityAdapter::with_home(home_dir.clone())));
        registry.register(Arc::new(CodexAdapter::with_home(home_dir.clone())));
        registry.register(Arc::new(ClaudeCodeAdapter::with_home(home_dir.clone())));
        registry.register(Arc::new(GrokBuildAdapter::with_sdk(
            home_dir,
            registry.grok_sdk.clone(),
        )));
        registry
    }

    pub fn grok_sdk(&self) -> &GrokSdkAccess {
        &self.grok_sdk
    }

    pub fn register(&mut self, adapter: Arc<dyn AgentAdapter>) {
        self.adapters.insert(adapter.kind(), adapter);
    }

    pub fn get(&self, kind: AdapterKind) -> Option<Arc<dyn AgentAdapter>> {
        self.adapters.get(&kind).cloned()
    }

    pub fn adapters(&self) -> Vec<Arc<dyn AgentAdapter>> {
        self.adapters.values().cloned().collect()
    }

    /// Runs discovery across all registered adapters, skipping individual unavailable tools.
    pub async fn discover_all(&self, limit: usize) -> Vec<DiscoveredSession> {
        let mut sessions = Vec::new();
        for adapter in self.adapters.values() {
            match adapter.discover_sessions().await {
                Ok(mut found) => sessions.append(&mut found),
                Err(err) => warn!(
                    adapter = ?adapter.kind(),
                    error = %err,
                    "adapter session discovery skipped"
                ),
            }
        }
        sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
        sessions.truncate(limit);
        sessions
    }

    /// Extracts an L0 draft through the registered adapter for `kind`.
    pub async fn extract_l0(
        &self,
        kind: AdapterKind,
        session_id: &str,
    ) -> Result<ContextPacketDraft, BridgeError> {
        self.extract_l0_with_mode(kind, session_id, L0ExtractionMode::Quick, None, false)
            .await
    }

    /// Extracts an L0 draft in either fast deterministic mode or agent self-summary mode,
    /// reusing the local SQLite draft cache when the source session has not changed.
    pub async fn extract_l0_with_mode(
        &self,
        kind: AdapterKind,
        session_id: &str,
        mode: L0ExtractionMode,
        state: Option<&LocalStateStore>,
        force_refresh: bool,
    ) -> Result<ContextPacketDraft, BridgeError> {
        let adapter = self
            .get(kind)
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: format!("{kind:?}"),
                detail: "adapter is not registered".to_owned(),
            })?;
        if mode == L0ExtractionMode::Quick {
            let live_base = adapter.extract_l0(session_id).await?;
            if let Some(store) = state
                && !force_refresh
                && let Some(updated_at) = live_base.source_session_updated_at
                && let Ok(Some(mut cached)) =
                    store.get_cached_l0_draft(kind, session_id, &updated_at.to_rfc3339())
            {
                refresh_draft_layer1_git(&mut cached, &live_base, None);
                return Ok(cached);
            }
            return Ok(live_base);
        }

        if let Some(store) = state
            && !force_refresh
            && let Ok(live_base) = adapter.extract_l0(session_id).await
            && let Some(updated_at) = live_base.source_session_updated_at
        {
            let key = updated_at.to_rfc3339();
            if let Ok(Some(mut cached)) = store.get_cached_l0_draft(kind, session_id, &key) {
                refresh_draft_layer1_git(&mut cached, &live_base, None);
                return Ok(cached);
            }
        }

        let draft = adapter.extract_l0_with_mode(session_id, mode).await?;
        if let Some(store) = state
            && let Some(updated_at) = draft.source_session_updated_at
        {
            let _ = store.put_cached_l0_draft(kind, session_id, &updated_at.to_rfc3339(), &draft);
        }
        Ok(draft)
    }

    /// Returns CLI readiness for all registered adapters in deterministic display order.
    pub fn cli_statuses(&self) -> Vec<AdapterCliStatus> {
        const ORDER: &[AdapterKind] = &[
            AdapterKind::Antigravity,
            AdapterKind::Codex,
            AdapterKind::ClaudeCode,
            AdapterKind::GrokBuild,
            AdapterKind::Cursor,
            AdapterKind::OpenCode,
            AdapterKind::Custom,
        ];
        let mut statuses = Vec::new();
        for kind in ORDER {
            if let Some(adapter) = self.adapters.get(kind) {
                statuses.push(adapter.cli_status());
            }
        }
        statuses
    }

    /// Loads any persisted user-configured CLI binary paths from `LocalStateStore`.
    pub fn apply_persisted_cli_paths(&self, state: &LocalStateStore) {
        for (&kind, adapter) in &self.adapters {
            if let Ok(Some(path)) = state.get_adapter_cli_path(kind) {
                adapter.set_binary_override(Some(path));
            }
        }
    }

    /// Validates, persists, and applies a user-supplied CLI path (or clears it when `None`).
    pub fn configure_cli_path(
        &self,
        state: &LocalStateStore,
        kind: AdapterKind,
        raw_path: Option<&str>,
    ) -> Result<AdapterCliStatus, BridgeError> {
        let adapter = self
            .get(kind)
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: format!("{kind:?}"),
                detail: "adapter is not registered".to_owned(),
            })?;

        let trimmed = raw_path.map(str::trim).filter(|s| !s.is_empty());
        if let Some(input) = trimmed {
            let expanded = expand_tilde(input);
            if !expanded.is_file() {
                return Err(BridgeError::Internal(format!(
                    "CLI executable not found at '{}'",
                    expanded.display()
                )));
            }
            state.set_adapter_cli_path(kind, &expanded)?;
            adapter.set_binary_override(Some(expanded));
        } else {
            state.clear_adapter_cli_path(kind)?;
            adapter.set_binary_override(None);
        }
        Ok(adapter.cli_status())
    }
}

fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use async_trait::async_trait;
    use chrono::Utc;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;
    use veon_protocol::{
        AdapterCapabilityMode, DecisionSyncPayload, SessionAttachMode, TurnStartPayload,
    };

    use super::*;
    use crate::adapter::{LocalTurnEvent, WriteBackOutcome};
    use crate::session::{RefreshMechanism, SessionSurface};

    struct CustomMockAdapter;

    #[async_trait]
    impl AgentAdapter for CustomMockAdapter {
        fn kind(&self) -> AdapterKind {
            AdapterKind::Custom
        }

        fn capability_mode(&self) -> AdapterCapabilityMode {
            AdapterCapabilityMode::Passive
        }

        async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
            Ok(vec![DiscoveredSession {
                adapter_kind: AdapterKind::Custom,
                capability_mode: AdapterCapabilityMode::Passive,
                surface: SessionSurface::Gui,
                session_id: "custom-1".to_owned(),
                name: None,
                title: "Custom tool thread".to_owned(),
                preview: "Preview".to_owned(),
                workspace_path: None,
                git_branch: None,
                model: None,
                updated_at: Utc::now(),
                active_writer_detected: false,
                supported_attach_modes: vec![SessionAttachMode::ForkNewSession],
                recommended_attach_mode: SessionAttachMode::ForkNewSession,
                refresh_mechanisms: vec![RefreshMechanism::WorkspaceFileAndMcp],
            }])
        }

        async fn run_read_only_turn(
            &self,
            _request: &TurnStartPayload,
            _workspace_root: &Path,
            _events_tx: mpsc::Sender<LocalTurnEvent>,
            _cancel: CancellationToken,
        ) -> Result<(), BridgeError> {
            Ok(())
        }

        async fn write_back_decision(
            &self,
            _workspace_root: &Path,
            _payload: &DecisionSyncPayload,
        ) -> Result<WriteBackOutcome, BridgeError> {
            Err(BridgeError::Internal("unused".to_owned()))
        }
    }

    #[tokio::test]
    async fn registry_discovers_pluggable_custom_adapters() {
        let mut registry = AdapterRegistry::new();
        registry.register(Arc::new(CustomMockAdapter));
        assert!(registry.get(AdapterKind::Custom).is_some());
        let found = registry.discover_all(10).await;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].session_id, "custom-1");
    }

    #[test]
    fn configures_and_rehydrates_adapter_cli_override_paths()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let fake_agy = dir.path().join("custom-agy");
        std::fs::write(&fake_agy, "#!/bin/sh\n")?;
        let state = LocalStateStore::open(dir.path().join("bridge.db"))?;

        let registry = AdapterRegistry::with_default_adapters(dir.path().to_path_buf());
        let updated =
            registry.configure_cli_path(&state, AdapterKind::Antigravity, fake_agy.to_str())?;
        assert!(updated.available);
        assert_eq!(
            updated.resolved_path.as_deref(),
            Some(fake_agy.to_string_lossy().as_ref())
        );
        assert_eq!(
            updated.configured_path.as_deref(),
            Some(fake_agy.to_string_lossy().as_ref())
        );

        let missing = registry.configure_cli_path(
            &state,
            AdapterKind::Antigravity,
            Some("/nonexistent/path/to/agy"),
        );
        assert!(missing.is_err());

        let reloaded = AdapterRegistry::with_default_adapters(dir.path().to_path_buf());
        reloaded.apply_persisted_cli_paths(&state);
        let statuses = reloaded.cli_statuses();
        let agy_status = statuses
            .iter()
            .find(|s| s.adapter_kind == AdapterKind::Antigravity);
        assert_eq!(
            agy_status.and_then(|s| s.configured_path.as_deref()),
            Some(fake_agy.to_string_lossy().as_ref())
        );
        Ok(())
    }
}
