use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use tracing::warn;
use veon_protocol::AdapterKind;

use crate::adapter::AgentAdapter;
use crate::discovery::DiscoveryConfig;
use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::runners::{AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter};
use crate::session::DiscoveredSession;

/// Open-Closed registry for local AI agent adapters.
///
/// Adding support for a new tool (e.g. Cursor or `OpenCode`) requires only implementing
/// `AgentAdapter` and calling `register(...)` without modifying discovery, daemon, or UI wiring.
#[derive(Clone, Default)]
pub struct AdapterRegistry {
    adapters: HashMap<AdapterKind, Arc<dyn AgentAdapter>>,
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
        let mut registry = Self::new();
        registry.register(Arc::new(AntigravityAdapter::with_home(home_dir.clone())));
        registry.register(Arc::new(CodexAdapter::with_home(home_dir.clone())));
        registry.register(Arc::new(ClaudeCodeAdapter::with_home(home_dir)));
        registry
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
        let adapter = self
            .get(kind)
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: format!("{kind:?}"),
                detail: "adapter is not registered".to_owned(),
            })?;
        adapter.extract_l0(session_id).await
    }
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
}
