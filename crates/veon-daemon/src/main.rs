mod commands;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use tracing_subscriber::EnvFilter;
use veon_protocol::{AdapterKind, ParticipantId, RoomId, SessionAttachMode};

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliAttachMode {
    Continue,
    Fork,
}

impl From<CliAttachMode> for SessionAttachMode {
    fn from(value: CliAttachMode) -> Self {
        match value {
            CliAttachMode::Continue => Self::ContinueInPlace,
            CliAttachMode::Fork => Self::ForkNewSession,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliAdapterKind {
    Antigravity,
    Codex,
    ClaudeCode,
    GrokBuild,
}

impl From<CliAdapterKind> for AdapterKind {
    fn from(value: CliAdapterKind) -> Self {
        match value {
            CliAdapterKind::Antigravity => Self::Antigravity,
            CliAdapterKind::Codex => Self::Codex,
            CliAdapterKind::ClaudeCode => Self::ClaudeCode,
            CliAdapterKind::GrokBuild => Self::GrokBuild,
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "veon-daemon",
    version,
    about = "Local Veon bridge CLI for session discovery, read-only turns, and decision write-back"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Check installed local agent binaries and session stores on this machine.
    Doctor,
    /// Discover local GUI and CLI AI sessions across all registered adapters.
    Discover {
        #[arg(long, default_value_t = 20)]
        limit: usize,
        #[arg(long)]
        json: bool,
    },
    /// Run the outbound secret scrubber on a text sample.
    Scrub {
        #[arg(long)]
        text: String,
    },
    /// Test atomic versioned `.veon/rooms/<id>/decisions/` write-back in a workspace.
    WriteDecision {
        #[arg(long)]
        workspace: PathBuf,
        #[arg(long)]
        room_id: Option<RoomId>,
        #[arg(long)]
        session_ref: Option<String>,
        #[arg(long, value_enum, default_value_t = CliAttachMode::Fork)]
        mode: CliAttachMode,
        #[arg(long)]
        content: String,
    },
    /// Execute a real strictly read-only Antigravity (`agy`) turn and stream parsed Veon events.
    TestAgy {
        #[arg(long)]
        workspace: PathBuf,
        #[arg(long)]
        prompt: String,
        #[arg(long)]
        resume: Option<String>,
        #[arg(long, value_enum, default_value_t = CliAttachMode::Continue)]
        mode: CliAttachMode,
        #[arg(long, default_value = "low")]
        effort: String,
    },
    /// Write a decision file and fork a live Antigravity GUI follow-up via `ConversationService`.
    SyncAgyGui {
        #[arg(long)]
        workspace: PathBuf,
        #[arg(long)]
        content: String,
        #[arg(long, default_value = "flash_lite")]
        model: String,
        #[arg(long)]
        delete_after: bool,
    },
    /// Extract a scrubbed L0 context draft from a local session via `AdapterRegistry`.
    ExtractL0 {
        #[arg(long, value_enum, default_value_t = CliAdapterKind::Antigravity)]
        adapter: CliAdapterKind,
        #[arg(long)]
        session_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Run the local MCP server over stdio for Codex, Claude Code, and other MCP clients.
    Mcp,
    /// Connect to a Veon server over WebSocket and serve an attached local agent session.
    Connect {
        #[arg(
            long,
            env = "VEON_SERVER_WS_URL",
            default_value = "ws://127.0.0.1:8787/ws"
        )]
        server: String,
        #[arg(long, env = "VEON_TOKEN")]
        token: String,
        #[arg(long)]
        room_id: RoomId,
        #[arg(long)]
        participant_id: ParticipantId,
        #[arg(long)]
        workspace: PathBuf,
        #[arg(long, value_enum, default_value_t = CliAdapterKind::Antigravity)]
        adapter: CliAdapterKind,
        #[arg(long, default_value = "low")]
        effort: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("warn,veon_bridge=info,veon_daemon=info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Mcp => commands::mcp::run_mcp_stdio().await?,
        Commands::Doctor => commands::inspect::run_doctor()?,
        Commands::Discover { limit, json } => commands::inspect::run_discover(limit, json).await?,
        Commands::Scrub { text } => commands::inspect::run_scrub(&text),
        Commands::WriteDecision {
            workspace,
            room_id,
            session_ref,
            mode,
            content,
        } => commands::agy::run_write_decision(
            &workspace,
            room_id,
            session_ref,
            mode.into(),
            content,
        )?,
        Commands::TestAgy {
            workspace,
            prompt,
            resume,
            mode,
            effort,
        } => commands::agy::run_test_agy(&workspace, prompt, resume, mode.into(), effort).await?,
        Commands::SyncAgyGui {
            workspace,
            content,
            model,
            delete_after,
        } => commands::agy::run_sync_agy_gui(&workspace, content, model, delete_after).await?,
        Commands::ExtractL0 {
            adapter,
            session_id,
            json,
        } => commands::inspect::run_extract_l0(adapter.into(), &session_id, json).await?,
        Commands::Connect {
            server,
            token,
            room_id,
            participant_id,
            workspace,
            adapter,
            effort,
        } => {
            commands::connect::run_connect(
                server,
                token,
                room_id,
                participant_id,
                workspace,
                adapter.into(),
                effort,
            )
            .await?;
        }
    }
    Ok(())
}
