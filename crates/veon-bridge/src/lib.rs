pub mod adapter;
pub mod discovery;
pub mod error;
pub mod extractor;
mod extractor_antigravity;
mod extractor_parse;
pub mod git_state;
pub mod l0_scrub;
pub mod l0_summary;
pub mod local_ipc;
pub mod mcp_config;
pub mod private_check;
mod private_file;
pub mod registry;
pub mod runners;
pub mod sandbox;
pub mod scrubber;
pub mod session;
pub mod session_matcher;
pub mod state;
mod state_calls;
mod state_discussions;
mod state_l0_cache;
mod state_prefs;
pub mod synthesizer;
pub mod transport;
pub mod writeback;
mod writeback_render;

pub use adapter::{
    AdapterCliStatus, AgentAdapter, LocalTurnEvent, OutboundReviewPolicy, SessionDelivery,
    WriteBackOutcome,
};
pub use discovery::{DiscoveryConfig, discover_all_sessions};
pub use error::BridgeError;
pub use extractor::{
    ContextPacketDraft, ContextStalenessReason, ContextStalenessReport, GitCodeState,
    capture_workspace_git_state, draft_from_discovered_session, extract_antigravity_l0,
    inspect_context_staleness, inspect_context_staleness_with_session,
};
pub use l0_scrub::{
    filter_safe_outbound_paths, scrub_context_packet_draft, scrub_publish_context_request,
};
pub use l0_summary::{L0ExtractionMode, L0SummarySource};
pub use local_ipc::{
    DesktopIpcDescriptor, IpcCallOutcomeRequest, IpcCallStatusResponse, IpcFindPeopleRequest,
    IpcFindPeopleResponse, IpcPerson, IpcRouter, IpcStageCallRequest, IpcStageCallResponse,
    LocalIpcClient, LocalIpcGuard, LocalIpcHandler, default_ipc_descriptor_path,
    start_local_ipc_server,
};
pub use mcp_config::{
    McpClientRegistrationStatus, inspect_mcp_registrations, register_mcp_client,
    resolve_veon_daemon_command,
};
pub use registry::AdapterRegistry;
pub use runners::{
    AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter, ConversationServiceClient,
    GuiConversationSummary,
};
pub use sandbox::ReadOnlySandboxPolicy;
pub use scrubber::{ScrubReport, SecretFinding, scrub_outbound_text};
pub use session::{DiscoveredSession, RefreshMechanism, SessionSurface};
pub use session_matcher::{
    MIN_RECOMMEND_SCORE, ScoredSession, SessionMatchInput, SessionMatchResult,
    match_sessions_for_call,
};
pub use state::{LocalStateStore, PersistedParticipantBinding};
pub use synthesizer::{
    CheckpointSynthesisInput, DecisionSynthesisInput, DeterministicLocalSynthesizer,
    LocalRunnerSynthesizer, RoadmapSynthesisInput, SynthesizedCheckpoint, SynthesizedDecisionDraft,
    SynthesizedRoadmapPatch, Synthesizer,
};
pub use transport::{
    BridgeClient, BridgeConnectionConfig, BridgeConnectionStatus, LocalParticipantBinding,
};
pub use writeback::{rebuild_room_projections, write_decision_file};
