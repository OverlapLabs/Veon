use anyhow::Result;
use veon_bridge::{
    AdapterRegistry, AntigravityAdapter, ClaudeCodeAdapter, CodexAdapter, DiscoveryConfig,
    GrokBuildAdapter, GrokSdkAccess, scrub_outbound_text,
};
use veon_protocol::AdapterKind;

pub fn run_doctor() -> Result<()> {
    let cfg = DiscoveryConfig::from_system()?;
    let agy = AntigravityAdapter::with_home(cfg.home_dir.clone());
    let codex = CodexAdapter::with_home(cfg.home_dir.clone());
    let grok = GrokBuildAdapter::with_home(cfg.home_dir.clone());
    let claude = ClaudeCodeAdapter::with_home(cfg.home_dir.clone());

    let agy_db = cfg
        .home_dir
        .join(".gemini")
        .join("antigravity")
        .join("conversation_summaries.db");
    let codex_db = cfg.home_dir.join(".codex").join("state_5.sqlite");
    let claude_dir = cfg.home_dir.join(".claude").join("projects");

    let sdk = GrokSdkAccess::with_home(&cfg.home_dir).status();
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
    println!(
        "Grok Build  : bin={:?} | sessions_dir={} | window_dir={} | sdk_installed={} | sdk_configured={} | browser_login={}",
        grok.resolve_grok_binary(),
        cfg.home_dir.join(".grok/sessions").is_dir(),
        cfg.home_dir
            .join(".grok/agent-host-daemon/sessions")
            .is_dir(),
        sdk.installed,
        sdk.authorized,
        sdk.browser.browser_available
    );
    Ok(())
}

pub async fn run_discover(limit: usize, as_json: bool) -> Result<()> {
    let registry = AdapterRegistry::from_system()?;
    let sessions = registry.discover_all(limit).await;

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

pub fn run_scrub(text: &str) {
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

pub async fn run_extract_l0(kind: AdapterKind, session_id: &str, as_json: bool) -> Result<()> {
    let registry = AdapterRegistry::from_system()?;
    let draft = registry.extract_l0(kind, session_id).await?;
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
