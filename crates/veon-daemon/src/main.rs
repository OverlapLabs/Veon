use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use tracing_subscriber::EnvFilter;
use veon_bridge::{
    AgentAdapter, AntigravityAdapter, BridgeClient, BridgeConnectionConfig, ClaudeCodeAdapter,
    CodexAdapter, ConversationServiceClient, DiscoveryConfig, LocalParticipantBinding,
    LocalStateStore, LocalTurnEvent, discover_all_sessions, extract_antigravity_l0,
    scrub_outbound_text, write_decision_file,
};
use veon_protocol::{
    DecisionId, DecisionSyncPayload, MessageId, MessageKind, ParticipantId, RoomId, RoomMessage,
    SessionAttachMode, TurnRunId, TurnStartPayload,
};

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
    /// Discover local GUI and CLI AI sessions (Antigravity, Codex, Claude Code).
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
    /// Test atomic `.veon/rooms/<id>/decision.md` write-back in a workspace.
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
    /// Extract a scrubbed L0 context draft from a local Antigravity GUI or CLI session.
    ExtractL0 {
        #[arg(long)]
        session_id: String,
        #[arg(long)]
        json: bool,
    },
    /// Connect to a Veon server over WebSocket and serve an attached local Antigravity session.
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
        #[arg(long, default_value = "low")]
        effort: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("warn,veon_bridge=info,veon_daemon=info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Doctor => run_doctor()?,
        Commands::Discover { limit, json } => run_discover(limit, json).await?,
        Commands::Scrub { text } => run_scrub(&text),
        Commands::WriteDecision {
            workspace,
            room_id,
            session_ref,
            mode,
            content,
        } => run_write_decision(&workspace, room_id, session_ref, mode.into(), content)?,
        Commands::TestAgy {
            workspace,
            prompt,
            resume,
            mode,
            effort,
        } => run_test_agy(&workspace, prompt, resume, mode.into(), effort).await?,
        Commands::SyncAgyGui {
            workspace,
            content,
            model,
            delete_after,
        } => run_sync_agy_gui(&workspace, content, model, delete_after).await?,
        Commands::ExtractL0 { session_id, json } => run_extract_l0(&session_id, json)?,
        Commands::Connect {
            server,
            token,
            room_id,
            participant_id,
            workspace,
            effort,
        } => {
            run_connect(server, token, room_id, participant_id, workspace, effort).await?;
        }
    }
    Ok(())
}

fn run_doctor() -> Result<()> {
    let cfg = DiscoveryConfig::from_system()?;
    let agy = AntigravityAdapter::with_home(cfg.home_dir.clone());
    let codex = CodexAdapter::with_home(cfg.home_dir.clone());
    let claude = ClaudeCodeAdapter::with_home(cfg.home_dir.clone());

    let agy_db = cfg
        .home_dir
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    let codex_db = cfg.home_dir.join(".codex").join("state_5.sqlite");
    let claude_dir = cfg.home_dir.join(".claude").join("projects");

    println!("Veon Local Bridge Doctor");
    println!("========================");
    println!(
        "Antigravity : bin={:?} | gui_db={}",
        agy.resolve_agy_binary(),
        agy_db.exists()
    );
    println!(
        "Codex       : bin={:?} | state_db={}",
        codex.resolve_codex_binary(),
        codex_db.exists()
    );
    println!(
        "Claude Code : bin={:?} | projects_dir={}",
        claude.resolve_claude_binary(),
        claude_dir.exists()
    );
    Ok(())
}

async fn run_discover(limit: usize, as_json: bool) -> Result<()> {
    let mut cfg = DiscoveryConfig::from_system()?;
    cfg.max_per_adapter = limit;
    let sessions = discover_all_sessions(&cfg).await?;

    if as_json {
        println!("{}", serde_json::to_string_pretty(&sessions)?);
        return Ok(());
    }

    if sessions.is_empty() {
        println!("No local AI sessions discovered.");
        return Ok(());
    }

    println!("Discovered {} local session(s):", sessions.len());
    for session in sessions {
        let ws = session
            .workspace_path
            .as_ref()
            .map_or_else(|| "-".to_owned(), |p| p.display().to_string());
        let writer = if session.active_writer_detected {
            "busy"
        } else {
            "idle"
        };
        println!(
            "- [{:?} | {:?} | {} | default={:?}] id={} | title=\"{}\" | workspace={}",
            session.adapter_kind,
            session.surface,
            writer,
            session.recommended_attach_mode,
            session.session_id,
            session.title,
            ws
        );
    }
    Ok(())
}

fn run_scrub(text: &str) {
    let report = scrub_outbound_text(text);
    if report.is_clean() {
        println!("CLEAN: no secrets detected.");
    } else {
        println!("FLAGGED: {} finding(s)", report.findings.len());
        for finding in report.findings {
            println!(
                "  - [{}] {} ({})",
                finding.rule_id, finding.description, finding.sample_preview
            );
        }
        println!("Redacted preview: {}", report.redacted_text);
    }
}

fn run_write_decision(
    workspace: &std::path::Path,
    room_id: Option<RoomId>,
    session_ref: Option<String>,
    attach_mode: SessionAttachMode,
    content: String,
) -> Result<()> {
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: room_id.unwrap_or_default(),
        participant_id: ParticipantId::new(),
        local_session_ref: session_ref,
        attach_mode,
        content,
    };
    let path = write_decision_file(workspace, &payload)?;
    println!("Decision synced to {}", path.display());
    Ok(())
}

async fn run_test_agy(
    workspace: &std::path::Path,
    prompt: String,
    resume: Option<String>,
    attach_mode: SessionAttachMode,
    effort: String,
) -> Result<()> {
    let adapter = AntigravityAdapter::from_system()?.with_effort(effort);
    let room_id = RoomId::new();
    let participant_id = ParticipantId::new();
    let request = TurnStartPayload {
        turn_run_id: TurnRunId::new(),
        room_id,
        participant_id,
        local_session_ref: resume,
        attach_mode,
        round_index: 1,
        round_limit: 2,
        peer_contexts: Vec::new(),
        unread_messages: vec![RoomMessage {
            id: MessageId::new(),
            room_id,
            seq: 1,
            sender_participant_id: None,
            kind: MessageKind::Chat,
            content: prompt,
            referenced_files: Vec::new(),
            mentions: Vec::new(),
            turn_run_id: None,
            created_at: chrono::Utc::now(),
        }],
        read_only: true,
    };

    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let cancel = tokio_util::sync::CancellationToken::new();

    let printer = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                LocalTurnEvent::Status {
                    status_text,
                    active_file,
                } => {
                    println!("\n[STATUS] {status_text} (file={active_file:?})");
                }
                LocalTurnEvent::Delta { text } => {
                    use std::io::Write as _;
                    print!("{text}");
                    let _ = std::io::stdout().flush();
                }
                LocalTurnEvent::NeedsReview {
                    redacted_content,
                    findings,
                    ..
                } => {
                    println!(
                        "\n[REVIEW REQUIRED] {} secret(s) detected; redacted preview:\n{}",
                        findings.len(),
                        redacted_content
                    );
                }
                LocalTurnEvent::Done {
                    referenced_files,
                    session_id,
                    ..
                } => {
                    println!(
                        "\n[DONE] session_id={session_id:?} | referenced_files={referenced_files:?}"
                    );
                }
            }
        }
    });

    adapter
        .run_read_only_turn(&request, workspace, tx, cancel)
        .await?;
    let _ = printer.await;
    Ok(())
}

async fn run_sync_agy_gui(
    workspace: &std::path::Path,
    content: String,
    model: String,
    delete_after: bool,
) -> Result<()> {
    let payload = DecisionSyncPayload {
        decision_id: DecisionId::new(),
        room_id: RoomId::new(),
        participant_id: ParticipantId::new(),
        local_session_ref: None,
        attach_mode: SessionAttachMode::ForkNewSession,
        content,
    };
    let decision_file = write_decision_file(workspace, &payload)?;
    let client = ConversationServiceClient::from_env()?;
    let created = client
        .create_decision_followup(&payload, &decision_file, Some(&model), None)
        .await?;
    println!(
        "Synced decision to {} and created Antigravity GUI conversation {} (title=\"{}\", project={:?})",
        decision_file.display(),
        created.id,
        created.title,
        created.project_id
    );
    if delete_after {
        client.delete_conversation(&created.id).await?;
        println!("Cleaned up test GUI conversation {}", created.id);
    }
    Ok(())
}

fn run_extract_l0(session_id: &str, as_json: bool) -> Result<()> {
    let cfg = DiscoveryConfig::from_system()?;
    let draft = extract_antigravity_l0(&cfg.home_dir, session_id)?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&draft)?);
        return Ok(());
    }
    println!("L0 Draft for session {}:", draft.session_id);
    println!("  Goal      : {}", draft.goal);
    println!("  Summary   : {}", draft.summary);
    println!("  Branch    : {:?}", draft.branch_name);
    println!("  Files     : {:?}", draft.files);
    println!("  Findings  : {} item(s)", draft.findings.len());
    for item in &draft.findings {
        println!("    - {item}");
    }
    println!("  Questions : {} item(s)", draft.assumptions.len());
    for q in &draft.assumptions {
        println!("    - {q}");
    }
    println!(
        "  Redactions: {} secret(s) scrubbed",
        draft.redactions.len()
    );
    Ok(())
}

async fn run_connect(
    server: String,
    token: String,
    room_id: RoomId,
    participant_id: ParticipantId,
    workspace: PathBuf,
    effort: String,
) -> Result<()> {
    let state = LocalStateStore::open_default()?;
    let adapter = Arc::new(AntigravityAdapter::from_system()?.with_effort(effort));
    let client = BridgeClient::new(BridgeConnectionConfig::new(server, token), state);
    client
        .register_binding(LocalParticipantBinding {
            room_id,
            participant_id,
            workspace_root: workspace,
            adapter,
        })
        .await;

    let shutdown = tokio_util::sync::CancellationToken::new();
    let shutdown_on_sig = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            shutdown_on_sig.cancel();
        }
    });

    println!(
        "Connecting veon-daemon bridge for room {room_id} / participant {participant_id} (Ctrl+C to stop)..."
    );
    client.run_with_reconnect(vec![room_id], shutdown).await;
    Ok(())
}
