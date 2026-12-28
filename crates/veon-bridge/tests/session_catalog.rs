use std::fs;
use std::path::Path;

use rusqlite::Connection;
use veon_bridge::{AdapterRegistry, DiscoveryConfig, discover_all_sessions};
use veon_protocol::AdapterKind;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn populate(home: &Path) -> TestResult {
    let codex = home.join(".codex");
    let agy = home.join(".gemini/antigravity");
    let claude = home.join(".claude/projects/project");
    for dir in [&codex, &agy, &claude] {
        fs::create_dir_all(dir)?;
    }
    let threads = Connection::open(codex.join("state_5.sqlite"))?;
    threads.execute_batch(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, preview TEXT,
         source TEXT, git_branch TEXT, model TEXT, updated_at INTEGER, updated_at_ms INTEGER,
         archived INTEGER DEFAULT 0);
         INSERT INTO threads VALUES ('archived', '', '', '', 'cli', NULL, NULL, 2000000000, NULL, 1);",
    )?;
    let summaries = Connection::open(agy.join("conversation_summaries.db"))?;
    summaries.execute_batch(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT,
         preview TEXT, workspace_uris TEXT, last_modified_time INTEGER, app_data_dir TEXT,
         not_fully_idle INTEGER, killed INTEGER);
         INSERT INTO conversation_summaries VALUES ('killed', '', '', '', 2000000000, '', 0, 1);",
    )?;
    for n in 0..32 {
        let ts = 1_700_000_000 + n;
        let title = format!("Design {n}");
        threads.execute(
            "INSERT INTO threads VALUES (?1, '', ?2, '', 'cli', NULL, NULL, ?3, NULL, 0)",
            rusqlite::params![format!("codex-{n}"), title, ts],
        )?;
        summaries.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, '', '', ?3, 'gui', 0, 0)",
            rusqlite::params![format!("agy-{n}"), title, ts],
        )?;
        let id = format!("claude-{n}");
        let data = serde_json::json!({
            "sessionId": id, "timestamp": ts.to_string(), "type": "user",
            "message": {"content": title},
        });
        fs::write(claude.join(format!("{id}.jsonl")), data.to_string())?;
    }
    Ok(())
}

#[tokio::test]
async fn all_adapters_return_older_sessions_before_the_requested_global_limit() -> TestResult {
    let dir = tempfile::tempdir()?;
    populate(dir.path())?;
    let registry = AdapterRegistry::with_default_adapters(dir.path().to_owned());
    let catalog = registry.discover_all(usize::MAX).await;
    assert_eq!(catalog.len(), 96);
    assert!(
        catalog
            .windows(2)
            .all(|w| w[0].updated_at >= w[1].updated_at)
    );
    for (kind, id) in [
        (AdapterKind::Codex, "codex-0"),
        (AdapterKind::ClaudeCode, "claude-0"),
        (AdapterKind::Antigravity, "agy-0"),
    ] {
        assert_eq!(
            catalog.iter().filter(|s| s.adapter_kind == kind).count(),
            32
        );
        assert!(catalog.iter().any(|s| s.session_id == id));
        let draft = registry.extract_l0(kind, id).await?;
        assert_eq!(draft.session_id, id);
        assert!(draft.goal.contains("Design 0"));
    }
    let recent = registry.discover_all(81).await;
    assert_eq!(recent.len(), 81);
    assert!(
        recent
            .iter()
            .all(|s| s.updated_at.timestamp() >= 1_700_000_005)
    );
    assert_eq!(registry.discover_all(0).await.len(), 0);

    let mut config = DiscoveryConfig::with_home(dir.path().to_owned());
    assert_eq!(discover_all_sessions(&config).await?.len(), 96);
    config.max_per_adapter = 5;
    assert_eq!(discover_all_sessions(&config).await?.len(), 15);
    Ok(())
}
