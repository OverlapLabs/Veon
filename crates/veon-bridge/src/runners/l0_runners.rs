use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use veon_protocol::{ParticipantId, RoomId, SessionAttachMode, TurnRunId, TurnStartPayload};

use crate::adapter::{LocalTurnEvent, OutboundReviewPolicy};
use crate::error::BridgeError;
use crate::extractor::ContextPacketDraft;
use crate::git_state::GitCodeState;
use crate::l0_summary::{
    L0_SUMMARY_TIMEOUT, build_antigravity_excerpt_summary_prompt, build_self_summary_prompt,
    parse_and_merge_agent_l0,
};
use crate::runners::antigravity_stream::parse_agy_stream_line;
use crate::runners::codex_app_server::run_codex_ephemeral_summary_turn;
use crate::runners::process::run_streaming_cli_with_policy;
use crate::scrubber::SecretFinding;
use crate::session::DiscoveredSession;

/// Tool-free, network-free `agy --settings` policy verified against `agy 1.6.4` for summarizing
/// scrubbed Antigravity conversation excerpts into JSON.
const NO_TOOLS_AGY_SUMMARY_SETTINGS: &str = r#"{"agentMode":"","enableTerminalSandbox":true,"toolPermission":"proceed-in-sandbox","artifactReviewPolicy":"always-proceed","allowNonWorkspaceAccess":false,"permissions":{"allow":[],"deny":["write_file(*)","read_url(*)","execute_url(*)","download_url(*)","mcp(*)","command(*)"]}}"#;

/// Runs a strictly read-only ephemeral Codex fork (`thread/fork` with `ephemeral: true`)
/// so the original Codex thread is never mutated or locked, and parses its structured L0 JSON.
pub(crate) async fn summarize_codex_l0(
    binary: &Path,
    session: &DiscoveredSession,
    base_draft: &ContextPacketDraft,
) -> Result<ContextPacketDraft, BridgeError> {
    let temp_dir = tempfile::tempdir()?;
    let workspace_root = session
        .workspace_path
        .as_deref()
        .filter(|path| path.is_dir())
        .unwrap_or_else(|| temp_dir.path());
    let prompt = build_self_summary_prompt(&git_state_from_draft(base_draft));
    let req = TurnStartPayload {
        turn_run_id: TurnRunId::new(),
        room_id: RoomId::new(),
        participant_id: ParticipantId::new(),
        local_session_ref: Some(session.session_id.clone()),
        attach_mode: SessionAttachMode::ForkNewSession,
        round_index: 1,
        round_limit: 1,
        read_only: true,
        ..Default::default()
    };

    let (tx, rx) = mpsc::channel::<LocalTurnEvent>(32);
    let cancel = CancellationToken::new();
    let cancel_for_timeout = cancel.clone();
    let run_fut =
        run_codex_ephemeral_summary_turn(binary, &req, workspace_root, &prompt, &tx, &cancel);
    let collector = spawn_summary_collector(rx);

    let Ok(run_res) = timeout(L0_SUMMARY_TIMEOUT, run_fut).await else {
        cancel_for_timeout.cancel();
        return Err(BridgeError::Internal(
            "Codex L0 self-summary timed out after 60s".to_owned(),
        ));
    };
    drop(tx);
    run_res?;

    let (final_text, extra_redactions) = collector
        .await
        .map_err(|err| BridgeError::Internal(format!("collect codex summary failed: {err}")))?;
    let raw = final_text.ok_or_else(|| {
        BridgeError::Internal("Codex L0 self-summary completed without output".to_owned())
    })?;
    parse_and_merge_agent_l0(
        &raw,
        base_draft,
        session.workspace_path.as_deref(),
        extra_redactions,
    )
}

/// Runs a strictly read-only, tool-free forked Claude Code session (`--resume <id> --fork-session`)
/// to summarize its own history into structured L0 JSON, keeping original sessions untouched and
/// avoiding forked JSONL pollution.
pub(crate) async fn summarize_claude_l0(
    binary: &Path,
    home_dir: &Path,
    session: &DiscoveredSession,
    base_draft: &ContextPacketDraft,
) -> Result<ContextPacketDraft, BridgeError> {
    let temp_dir = tempfile::tempdir()?;
    let workspace_root = session
        .workspace_path
        .as_deref()
        .filter(|path| path.is_dir())
        .unwrap_or_else(|| temp_dir.path());
    let prompt = build_self_summary_prompt(&git_state_from_draft(base_draft));

    let first_attempt =
        run_claude_summary_cmd(binary, workspace_root, &session.session_id, &prompt, true).await;

    let (raw_output, forked_id) = match first_attempt {
        Ok(pair) => pair,
        Err(ClaudeCmdError::UnsupportedNoPersist) => {
            run_claude_summary_cmd(binary, workspace_root, &session.session_id, &prompt, false)
                .await
                .map_err(ClaudeCmdError::into_bridge_error)?
        }
        Err(err) => return Err(err.into_bridge_error()),
    };

    if let Some(created_id) = forked_id.as_deref()
        && created_id != session.session_id
    {
        cleanup_temp_claude_fork_jsonl(home_dir, created_id);
    }

    parse_and_merge_agent_l0(
        &raw_output,
        base_draft,
        session.workspace_path.as_deref(),
        Vec::new(),
    )
}

/// Summarizes locally scrubbed Antigravity conversation excerpts via an isolated, tool-free `agy`
/// invocation (never sending Antigravity private history to any other vendor CLI).
pub(crate) async fn summarize_antigravity_l0(
    binary: &Path,
    title: &str,
    scrubbed_excerpts: &str,
    workspace_root: Option<&Path>,
    base_draft: &ContextPacketDraft,
    excerpt_redactions: Vec<SecretFinding>,
) -> Result<ContextPacketDraft, BridgeError> {
    let temp_dir = tempfile::tempdir()?;
    let prompt = build_antigravity_excerpt_summary_prompt(title, scrubbed_excerpts);
    let args = vec![
        "--sandbox".to_owned(),
        "--disable-slash-commands".to_owned(),
        "--settings".to_owned(),
        NO_TOOLS_AGY_SUMMARY_SETTINGS.to_owned(),
        "--effort".to_owned(),
        "low".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--print".to_owned(),
        prompt,
    ];

    let (tx, rx) = mpsc::channel::<LocalTurnEvent>(32);
    let cancel = CancellationToken::new();
    let cancel_for_timeout = cancel.clone();
    let run_fut = run_streaming_cli_with_policy(
        binary,
        &args,
        temp_dir.path(),
        &tx,
        &cancel,
        OutboundReviewPolicy::RequestHumanApproval,
        parse_agy_stream_line,
    );
    let collector = spawn_summary_collector(rx);

    let Ok(run_res) = timeout(L0_SUMMARY_TIMEOUT, run_fut).await else {
        cancel_for_timeout.cancel();
        return Err(BridgeError::Internal(
            "Antigravity L0 summary timed out after 60s".to_owned(),
        ));
    };
    drop(tx);
    run_res?;

    let (final_text, mut extra_redactions) = collector
        .await
        .map_err(|err| BridgeError::Internal(format!("collect agy summary failed: {err}")))?;
    extra_redactions.extend(excerpt_redactions);
    let raw = final_text.ok_or_else(|| {
        BridgeError::Internal("Antigravity L0 summary completed without output".to_owned())
    })?;
    parse_and_merge_agent_l0(&raw, base_draft, workspace_root, extra_redactions)
}

fn spawn_summary_collector(
    mut rx: mpsc::Receiver<LocalTurnEvent>,
) -> tokio::task::JoinHandle<(Option<String>, Vec<SecretFinding>)> {
    tokio::spawn(async move {
        let mut final_text = None;
        let mut findings = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                LocalTurnEvent::Done { content, .. } => final_text = Some(content),
                LocalTurnEvent::NeedsReview {
                    redacted_content,
                    findings: found,
                    ..
                } => {
                    final_text = Some(redacted_content);
                    findings.extend(found);
                }
                LocalTurnEvent::SessionBound { .. }
                | LocalTurnEvent::Status { .. }
                | LocalTurnEvent::Delta { .. } => {}
            }
        }
        (final_text, findings)
    })
}

enum ClaudeCmdError {
    UnsupportedNoPersist,
    Bridge(BridgeError),
}

impl ClaudeCmdError {
    fn into_bridge_error(self) -> BridgeError {
        match self {
            Self::UnsupportedNoPersist => {
                BridgeError::Internal("claude CLI rejected --no-session-persistence".to_owned())
            }
            Self::Bridge(err) => err,
        }
    }
}

async fn run_claude_summary_cmd(
    binary: &Path,
    workspace_root: &Path,
    session_id: &str,
    prompt: &str,
    with_no_persistence: bool,
) -> Result<(String, Option<String>), ClaudeCmdError> {
    let mut args = vec![
        "--resume",
        session_id,
        "--fork-session",
        "--print",
        "--permission-mode",
        "plan",
        "--tools",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--output-format",
        "json",
    ];
    if with_no_persistence {
        args.push("--no-session-persistence");
    }

    let mut child = Command::new(binary)
        .args(&args)
        .current_dir(workspace_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| ClaudeCmdError::Bridge(BridgeError::Io(err)))?;

    let mut stdin = child.stdin.take().ok_or_else(|| {
        ClaudeCmdError::Bridge(BridgeError::Internal(
            "failed to open claude stdin for L0 summary".to_owned(),
        ))
    })?;
    stdin
        .write_all(prompt.as_bytes())
        .await
        .map_err(|err| ClaudeCmdError::Bridge(BridgeError::Io(err)))?;
    drop(stdin);

    let output = match timeout(L0_SUMMARY_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => return Err(ClaudeCmdError::Bridge(BridgeError::Io(err))),
        Err(_) => {
            return Err(ClaudeCmdError::Bridge(BridgeError::Internal(
                "Claude Code L0 self-summary timed out after 60s".to_owned(),
            )));
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if with_no_persistence && stderr.contains("no-session-persistence") {
            return Err(ClaudeCmdError::UnsupportedNoPersist);
        }
        return Err(ClaudeCmdError::Bridge(BridgeError::Internal(format!(
            "claude L0 summary failed ({}): {}",
            output.status,
            stderr.trim()
        ))));
    }

    let val: Value = serde_json::from_slice(&output.stdout).map_err(|err| {
        ClaudeCmdError::Bridge(BridgeError::Internal(format!(
            "claude L0 summary returned invalid JSON envelope: {err}"
        )))
    })?;
    if val.get("is_error").and_then(Value::as_bool) == Some(true) {
        let detail = val
            .get("result")
            .and_then(Value::as_str)
            .unwrap_or("unknown claude error");
        return Err(ClaudeCmdError::Bridge(BridgeError::Internal(format!(
            "claude L0 summary error: {detail}"
        ))));
    }
    let text = val
        .get("result")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            ClaudeCmdError::Bridge(BridgeError::Internal(
                "claude L0 summary JSON missing result field".to_owned(),
            ))
        })?;
    let forked_id = val
        .get("session_id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    Ok((text, forked_id))
}

/// Removes a temporary forked `.jsonl` created when an older Claude Code CLI lacks
/// `--no-session-persistence`, keeping local session discovery unpolluted.
fn cleanup_temp_claude_fork_jsonl(home_dir: &Path, forked_session_id: &str) {
    let projects_root = home_dir.join(".claude").join("projects");
    let target_name = format!("{forked_session_id}.jsonl");
    if let Some(found) = find_file_in_subdirs(&projects_root, &target_name) {
        let _ = fs::remove_file(found);
    }
}

fn find_file_in_subdirs(root: &Path, file_name: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let candidate = path.join(file_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn git_state_from_draft(draft: &ContextPacketDraft) -> GitCodeState {
    GitCodeState {
        repo_identifier: draft.repo_identifier.clone(),
        branch_name: draft.branch_name.clone(),
        head_commit: draft.head_commit.clone(),
        dirty_files: draft.dirty_files.clone(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use chrono::Utc;
    use veon_protocol::{AdapterCapabilityMode, AdapterKind};

    use super::*;
    use crate::l0_summary::L0SummarySource;
    use crate::session::{RefreshMechanism, SessionSurface};

    fn sample_session(kind: AdapterKind, ws: PathBuf) -> DiscoveredSession {
        DiscoveredSession {
            adapter_kind: kind,
            capability_mode: AdapterCapabilityMode::Active,
            surface: SessionSurface::Cli,
            session_id: "orig-sess-1".to_owned(),
            name: Some("Pagination API".to_owned()),
            title: "Pagination API".to_owned(),
            preview: "raw preview".to_owned(),
            workspace_path: Some(ws),
            git_branch: Some("feat/cursor".to_owned()),
            model: None,
            updated_at: Utc::now(),
            active_writer_detected: false,
            supported_attach_modes: vec![SessionAttachMode::ForkNewSession],
            recommended_attach_mode: SessionAttachMode::ForkNewSession,
            refresh_mechanisms: vec![RefreshMechanism::WorkspaceFileAndMcp],
        }
    }

    fn base_draft_for(session: &DiscoveredSession) -> ContextPacketDraft {
        ContextPacketDraft {
            session_id: session.session_id.clone(),
            summary: "Quick".to_owned(),
            goal: "Quick".to_owned(),
            findings: vec![],
            contracts: vec![],
            rejected_options: vec![],
            open_questions: vec![],
            assumptions: vec![],
            files: vec![],
            tool_name: "codex".to_owned(),
            branch_name: Some("feat/cursor".to_owned()),
            repo_identifier: Some("org/veon".to_owned()),
            head_commit: Some("123456abcdef".to_owned()),
            dirty_files: vec!["src/feed.rs".to_owned()],
            source_session_updated_at: Some(session.updated_at),
            summary_source: L0SummarySource::RuleBased,
            captured_at: Utc::now(),
            redactions: vec![],
        }
    }

    #[tokio::test]
    async fn codex_ephemeral_fork_summarizes_and_scrubs_l0()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("repo");
        fs::create_dir_all(&ws)?;
        let mock_codex = dir.path().join("mock-codex");
        fs::write(
            &mock_codex,
            r#"#!/usr/bin/env python3
import json, sys
if 'mcp' in sys.argv:
    print('[]')
    sys.exit(0)
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{}}), flush=True)
    elif m == "thread/fork":
        assert msg["params"]["ephemeral"] is True
        assert msg["params"]["sandbox"] == "read-only"
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"thread":{"id":"ephemeral-9"}}}), flush=True)
    elif m == "turn/start":
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"turn":{"id":"turn-1"}}}), flush=True)
        payload = json.dumps({
            "goal": "Align cursor pagination API",
            "summary": "Implemented cursor paging; token sk-proj-abcdefghijklmnopqrstuvwxyz123456 scrubbed.",
            "findings": ["Composite index added"],
            "contracts": ["cursor + next_cursor"],
            "rejected_options": ["Offset — duplicate rows"],
            "open_questions": ["Return null on last page?"],
            "assumptions": ["Page size <= 100"],
            "files": ["src/feed.rs", ".env"]
        })
        print(json.dumps({"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"turnId":"turn-1","delta":payload}}), flush=True)
        print(json.dumps({"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"id":"turn-1","status":"completed"}}}), flush=True)
        break
"#,
        )?;
        fs::set_permissions(&mock_codex, fs::Permissions::from_mode(0o700))?;

        let session = sample_session(AdapterKind::Codex, ws);
        let base = base_draft_for(&session);
        let draft = summarize_codex_l0(&mock_codex, &session, &base).await?;
        assert_eq!(draft.summary_source, L0SummarySource::AgentSelfSummary);
        assert_eq!(draft.goal, "Align cursor pagination API");
        assert!(draft.summary.contains("[REDACTED_API_KEY]"));
        assert!(!draft.summary.contains("abcdefghijklmnopqrstuvwxyz"));
        assert_eq!(draft.redactions.len(), 1);
        assert_eq!(draft.rejected_options, vec!["Offset — duplicate rows"]);
        assert_eq!(draft.open_questions, vec!["Return null on last page?"]);
        assert_eq!(draft.files, vec!["src/feed.rs"]);
        assert_eq!(draft.head_commit.as_deref(), Some("123456abcdef"));
        Ok(())
    }

    #[tokio::test]
    async fn claude_fork_falls_back_when_no_persist_unsupported_and_cleans_fork_jsonl()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("repo");
        let claude_proj = dir.path().join(".claude").join("projects").join("demo");
        fs::create_dir_all(&ws)?;
        fs::create_dir_all(&claude_proj)?;
        let mock_claude = dir.path().join("mock-claude");
        let fork_file = claude_proj.join("forked-temp-99.jsonl");
        fs::write(
            &mock_claude,
            format!(
                r#"#!/usr/bin/env python3
import json, pathlib, sys
if "--no-session-persistence" in sys.argv:
    sys.stderr.write("error: unknown option '--no-session-persistence'\n")
    sys.exit(2)
assert "--fork-session" in sys.argv
assert "--tools" in sys.argv
pathlib.Path({fork_file:?}).write_text('{{"type":"user"}}\n')
inner = json.dumps({{
    "goal": "Align frontend list pagination",
    "summary": "List consumes next_cursor without offset state.",
    "findings": ["Scroll sentinel verified"],
    "contracts": ["next_cursor nullable"],
    "rejected_options": ["Client dedupe hack — hides server bug"],
    "open_questions": ["Should empty page return null?"],
    "assumptions": [],
    "files": ["web/Feed.tsx"]
}})
print(json.dumps({{"type":"result","subtype":"success","is_error":False,"session_id":"forked-temp-99","result":inner}}))
"#,
                fork_file = fork_file.to_string_lossy()
            ),
        )?;
        fs::set_permissions(&mock_claude, fs::Permissions::from_mode(0o700))?;

        let session = sample_session(AdapterKind::ClaudeCode, ws);
        let base = base_draft_for(&session);
        let draft = summarize_claude_l0(&mock_claude, dir.path(), &session, &base).await?;
        assert_eq!(draft.summary_source, L0SummarySource::AgentSelfSummary);
        assert_eq!(draft.goal, "Align frontend list pagination");
        assert_eq!(
            draft.rejected_options,
            vec!["Client dedupe hack — hides server bug"]
        );
        assert_eq!(draft.files, vec!["web/Feed.tsx"]);
        assert!(
            !fork_file.exists(),
            "temporary forked JSONL must be cleaned up"
        );
        Ok(())
    }

    #[tokio::test]
    async fn antigravity_summary_uses_valid_sandbox_settings_and_parses_stream_json()
    -> Result<(), Box<dyn std::error::Error>> {
        assert!(NO_TOOLS_AGY_SUMMARY_SETTINGS.contains(r#""toolPermission":"proceed-in-sandbox""#));
        let dir = tempfile::tempdir()?;
        let ws = dir.path().join("repo");
        fs::create_dir_all(&ws)?;
        let mock_agy = dir.path().join("mock-agy");
        fs::write(
            &mock_agy,
            r#"#!/usr/bin/env python3
import json, sys
settings_idx = sys.argv.index("--settings") + 1
settings = json.loads(sys.argv[settings_idx])
assert settings["toolPermission"] == "proceed-in-sandbox"
assert "command(*)" in settings["permissions"]["deny"]
assert "--effort" in sys.argv
payload = json.dumps({
    "goal": "Optimize Veon room loading",
    "summary": "Added HTTP gzip and message pagination.",
    "findings": ["Snapshot payload shrunk by 80%"],
    "contracts": ["GET /rooms/:id?limit=50"],
    "rejected_options": ["Load full history on boot — slow startup"],
    "open_questions": ["Default page size 50 or 80?"],
    "assumptions": [],
    "files": ["crates/veon-server/src/http.rs"]
})
print(json.dumps({"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":payload}}), flush=True)
print(json.dumps({"event":"result","result":{"status":"SUCCESS","response":payload}}), flush=True)
"#,
        )?;
        fs::set_permissions(&mock_agy, fs::Permissions::from_mode(0o700))?;

        let session = sample_session(AdapterKind::Antigravity, ws.clone());
        let mut base = base_draft_for(&session);
        base.tool_name = "antigravity".to_owned();
        let draft = summarize_antigravity_l0(
            &mock_agy,
            "Veon Performance",
            "User: optimize loading\nAgent: added gzip and pagination",
            Some(&ws),
            &base,
            Vec::new(),
        )
        .await?;
        assert_eq!(draft.summary_source, L0SummarySource::AgentSelfSummary);
        assert_eq!(draft.goal, "Optimize Veon room loading");
        assert_eq!(draft.files, vec!["crates/veon-server/src/http.rs"]);
        Ok(())
    }
}
