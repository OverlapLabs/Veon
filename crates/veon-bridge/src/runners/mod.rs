pub mod antigravity;
pub mod antigravity_api;
mod antigravity_followup;
pub mod antigravity_stream;
pub mod claude;
pub mod claude_stream;
pub mod codex;
pub(crate) mod codex_app_server;
pub(crate) mod codex_followup;
pub(crate) mod codex_rpc;
pub(crate) mod codex_stream;
pub mod process;
pub mod prompt;
mod thought;

pub use antigravity::AntigravityAdapter;
pub use antigravity_api::{ConversationServiceClient, GuiConversationSummary};
pub use claude::ClaudeCodeAdapter;
pub use codex::CodexAdapter;
