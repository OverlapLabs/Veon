pub mod adapter;
pub mod discovery;
pub mod error;
pub mod extractor;
pub mod registry;
pub mod runners;
pub mod sandbox;
pub mod scrubber;
pub mod session;
pub mod state;
pub mod transport;
pub mod writeback;

pub use adapter::{
    AdapterCliStatus, AgentAdapter, LocalTurnEvent, OutboundReviewPolicy, WriteBackOutcome,
};
pub use discovery::{DiscoveryConfig, discover_all_sessions};
pub use error::BridgeError;
pub use extractor::{ContextPacketDraft, draft_from_discovered_session, extract_antigravity_l0};
pub use registry::AdapterRegistry;
pub use runners::{
    AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter, ConversationServiceClient,
    GuiConversationSummary,
};
pub use sandbox::ReadOnlySandboxPolicy;
pub use scrubber::{ScrubReport, SecretFinding, scrub_outbound_text};
pub use session::{DiscoveredSession, RefreshMechanism, SessionSurface};
pub use state::{LocalStateStore, PersistedParticipantBinding};
pub use transport::{
    BridgeClient, BridgeConnectionConfig, BridgeConnectionStatus, LocalParticipantBinding,
};
pub use writeback::write_decision_file;
