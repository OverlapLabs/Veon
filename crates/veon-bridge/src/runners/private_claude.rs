use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::claude::parse_claude_stream_line;
use super::process::run_streaming_cli_with_policy;
use crate::private_check::PrivateCheck;
use crate::{BridgeError, ClaudeCodeAdapter, LocalTurnEvent, OutboundReviewPolicy};

// Shared by mounted group turns and private checks. The user-operated
// Claude Code process keeps its normal configuration, including Veon MCP.
pub(super) const READ_ONLY_OPTIONS: [&str; 9] = [
    "--permission-mode",
    "plan",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--tools",
    "Read,Grep,Glob",
    "--output-format",
    "stream-json",
    "--verbose",
];

pub(super) async fn run(
    adapter: &ClaudeCodeAdapter,
    check: &PrivateCheck,
    events: mpsc::Sender<LocalTurnEvent>,
    cancel: CancellationToken,
) -> Result<(), BridgeError> {
    let binary =
        adapter
            .resolve_claude_binary()
            .ok_or_else(|| BridgeError::AdapterUnavailable {
                adapter: "Claude Code".into(),
                detail: "未找到 Claude Code CLI".into(),
            })?;
    let mut args = ClaudeCodeAdapter::build_read_only_args(&check.request, &check.prompt);
    args.insert(0, "--no-session-persistence".to_owned());
    run_streaming_cli_with_policy(
        &binary,
        &args,
        &check.workspace,
        &events,
        &cancel,
        OutboundReviewPolicy::RequestHumanApproval,
        parse_claude_stream_line,
    )
    .await
}
