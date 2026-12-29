use std::path::Path;
use std::sync::Arc;

use veon_protocol::{ParticipantId, RoomId};

use super::*;
use crate::{AgentAdapter, CodexAdapter};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn target(
    root: &Path,
    adapter: Arc<dyn AgentAdapter>,
) -> (ParticipantSummary, LocalParticipantBinding) {
    let p = ParticipantSummary {
        id: ParticipantId::new(),
        room_id: RoomId::new(),
        kind: ParticipantKind::Agent,
        display_name: "Test".to_owned(),
        owner_user_id: UserId::new(),
        device_id: Some(DeviceId::new()),
        adapter_kind: Some(adapter.kind()),
        capability_mode: Some(AdapterCapabilityMode::Active),
        attach_mode: Some(veon_protocol::SessionAttachMode::ForkNewSession),
        local_session_ref: Some("original".to_owned()),
        role_tag: None,
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: false,
    };
    let binding = LocalParticipantBinding {
        room_id: p.room_id,
        participant_id: p.id,
        workspace_root: root.to_path_buf(),
        adapter,
    };
    (p, binding)
}

#[test]
fn requires_the_same_owner_device_room_and_original_session() -> TestResult {
    let dir = tempfile::tempdir()?;
    let (mut p, mut binding) = target(
        dir.path(),
        Arc::new(CodexAdapter::with_home(dir.path().to_path_buf())),
    );
    let device = p.device_id.ok_or("missing test device")?;
    let owner = p.owner_user_id;
    assert!(valid_target(&p, &binding, owner, device, "original"));
    assert!(!valid_target(
        &p,
        &binding,
        UserId::new(),
        device,
        "original"
    ));
    assert!(!valid_target(
        &p,
        &binding,
        owner,
        DeviceId::new(),
        "original"
    ));
    assert!(!valid_target(&p, &binding, owner, device, "runtime"));
    for status in [
        ParticipantStatus::Offline,
        ParticipantStatus::Dormant,
        ParticipantStatus::Detached,
    ] {
        p.status = status;
        assert!(!valid_target(&p, &binding, owner, device, "original"));
    }
    p.status = ParticipantStatus::Live;
    binding.room_id = RoomId::new();
    assert!(!valid_target(&p, &binding, owner, device, "original"));
    let id = p.id.to_string();
    assert!(!valid_input("", "x"));
    assert!(!valid_input(&id, "  "));
    assert!(!valid_input(&id, "a\0b"));
    assert!(valid_input(&id, &"🌱".repeat(MAX_TEXT_UNITS / 2)));
    assert!(!valid_input(&id, &"🌱".repeat(MAX_TEXT_UNITS / 2 + 1)));
    Ok(())
}

#[test]
fn locks_each_original_session_independently() -> TestResult {
    let lease = SessionLease::acquire(AdapterKind::Codex, "shared").ok_or("busy")?;
    assert!(SessionLease::acquire(AdapterKind::Codex, "shared").is_none());
    assert!(SessionLease::acquire(AdapterKind::ClaudeCode, "shared").is_some());
    drop(lease);
    assert!(SessionLease::acquire(AdapterKind::Codex, "shared").is_some());
    Ok(())
}

#[test]
fn crash_or_uncertain_delivery_never_replays_but_busy_can_retry() -> TestResult {
    let dir = tempfile::tempdir()?;
    let (p, _) = target(
        dir.path(),
        Arc::new(CodexAdapter::with_home(dir.path().to_path_buf())),
    );
    let path = dir.path().join("state.db");
    let db = LocalStateStore::open(path.clone())?;
    let id = p.id.to_string();
    let receipt = Receipt::new(&db, &id, &p, "private text");
    assert!(receipt.reserve());
    assert_eq!(
        receipt.finish(LocalHandoffStatus::Busy),
        LocalHandoffStatus::Busy
    );
    assert!(receipt.reserve());
    let reopened = LocalStateStore::open(path)?;
    let retry = Receipt::new(&reopened, &id, &p, "private text");
    assert_eq!(retry.previous(), Some(LocalHandoffStatus::Unconfirmed));
    assert!(!retry.reserve());
    assert_eq!(
        receipt.finish(LocalHandoffStatus::Delivered),
        LocalHandoffStatus::Delivered
    );
    assert_eq!(retry.previous(), Some(LocalHandoffStatus::Delivered));
    let edited = Receipt::new(&reopened, &id, &p, "other text");
    assert_eq!(edited.previous(), Some(LocalHandoffStatus::Unconfirmed));
    assert!(!edited.reserve());
    let stored: String = reopened.connect()?.query_row(
        "SELECT value FROM bridge_meta WHERE key = ?1",
        [&receipt.key],
        |row| row.get(0),
    )?;
    assert!(!stored.contains("private text"));
    assert!(!stored.contains("original"));
    Ok(())
}

#[cfg(unix)]
mod cli {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::ClaudeCodeAdapter;

    fn install_fake(dir: &Path, adapter: &dyn AgentAdapter, script: &str) -> TestResult {
        let file = dir.join("fake-cli");
        fs::write(&file, script)?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700))?;
        adapter.set_binary_override(Some(file.clone()));
        assert_eq!(adapter.cli_status().resolved_path.as_deref(), file.to_str());
        Ok(())
    }

    #[tokio::test]
    async fn codex_checks_old_binding_and_does_not_retry_after_a_late_writer_error() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = Arc::new(CodexAdapter::with_home(root.to_path_buf()));
        install_fake(
            root,
            adapter.as_ref(),
            r"#!/usr/bin/env python3
import json, sys
if 'mcp' in sys.argv:
    print('[]')
    sys.exit(0)
for line in sys.stdin:
    msg = json.loads(line)
    if msg['method'] == 'initialize':
        print(json.dumps({'id':1, 'result':{}}), flush=True)
    elif msg['method'] == 'thread/resume':
        print(json.dumps({'id':2, 'result':{'thread':{'id':'original'}}}), flush=True)
    elif msg['method'] == 'turn/start':
        with open('sent','a') as log: log.write(msg['params']['input'][0]['text'])
        print(json.dumps({'id':3,'error':{'message':'already has an active writer'}}), flush=True)
",
        )?;
        let codex = root.join(".codex");
        fs::create_dir_all(codex.join("sqlite"))?;
        let db = rusqlite::Connection::open(codex.join("state_5.sqlite"))?;
        db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, archived INTEGER,
            updated_at INTEGER, updated_at_ms INTEGER, title TEXT DEFAULT '', preview TEXT DEFAULT '',
            source TEXT DEFAULT 'cli', git_branch TEXT, model TEXT);")?;
        db.execute(
            "INSERT INTO threads (id,cwd,archived,updated_at) VALUES ('original',?1,0,10)",
            [root.to_str()],
        )?;
        for index in 0..20 {
            db.execute(
                "INSERT INTO threads (id,cwd,archived,updated_at) VALUES (?1,?2,0,20)",
                params![index, root.to_str()],
            )?;
        }
        assert!(
            crate::discovery::codex::discover_codex_sessions(root, 20)?
                .iter()
                .all(|s| s.session_id != "original")
        );
        let catalog = adapter.discover_sessions().await?;
        assert_eq!(catalog[20].session_id, "original");
        let writer = rusqlite::Connection::open(codex.join("sqlite/codex.db"))?;
        writer.execute_batch(
            "CREATE TABLE active_chat_turns (thread_id TEXT PRIMARY KEY);
            INSERT INTO active_chat_turns VALUES ('original');",
        )?;
        let (p, binding) = target(root, adapter.clone());
        let store = LocalStateStore::open(root.join("bridge.db"))?;
        let receipt = Receipt::new(&store, &p.id.to_string(), &p, "once");
        assert_eq!(
            deliver(&binding, "original", "once", &receipt, || true).await,
            LocalHandoffStatus::Busy
        );
        assert!(receipt.previous().is_none());
        assert!(!root.join("sent").exists());
        writer.execute("DELETE FROM active_chat_turns", [])?;
        for _ in 0..2 {
            assert_eq!(
                deliver(&binding, "original", "once", &receipt, || true).await,
                LocalHandoffStatus::Unconfirmed
            );
        }
        assert_eq!(fs::read_to_string(root.join("sent"))?, "once");
        db.execute("UPDATE threads SET archived = 1 WHERE id = 'original'", [])?;
        assert!(adapter.local_handoff_target("original").is_none());
        Ok(())
    }

    #[tokio::test]
    async fn codex_checks_thread_before_exactly_one_private_read_only_turn() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = CodexAdapter::with_home(root.to_path_buf());
        install_fake(
            root,
            &adapter,
            r"#!/usr/bin/env python3
import json, sys
def send(message):
    print(json.dumps(message), flush=True)
if 'mcp' in sys.argv:
    print('[]')
    sys.exit(0)
for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg['method'], msg['params']
    if method == 'initialize':
        send({'id':1, 'result':{}})
    elif method == 'thread/resume':
        sid = params['threadId']
        assert params['sandbox'] == 'read-only' and params['approvalPolicy'] == 'never'
        with open('resumed','a') as log: log.write(sid+'\n')
        if sid == 'busy':
            send({'id':2, 'error':{'message':'thread-store conflict: already has an active writer'}})
        else:
            send({'id':2, 'result':{'thread':{'id':'original'}}})
    elif method == 'thread/fork':
        open('forked','w').close()
    elif method == 'turn/start':
        assert params['threadId'] == sid == 'original'
        assert params['sandboxPolicy']['type'] == 'readOnly' and params['approvalPolicy'] == 'never'
        with open('sent','a') as log: log.write(params['input'][0]['text'])
        send({'id':3,'result':{'turn':{'id':'turn-1'}}})
        send({'method':'item/agentMessage/delta','params':{'delta':'Private answer'}})
        send({'method':'turn/completed','params':{'turn':{'id':'turn-1','status':'completed'}}})
",
        )?;
        let text = "保留原文\n二次确认  ";
        for (session, expected) in [
            ("busy", LocalHandoffStatus::Busy),
            ("changed", LocalHandoffStatus::Manual),
            ("original", LocalHandoffStatus::Delivered),
        ] {
            assert_eq!(
                adapter.send_local_handoff(root, session, text).await,
                expected
            );
        }
        assert_eq!(
            fs::read_to_string(root.join("resumed"))?,
            "busy\nchanged\noriginal\n"
        );
        assert_eq!(fs::read_to_string(root.join("sent"))?, text);
        assert!(!root.join("forked").exists());
        assert!(!root.join(".veon").exists());
        Ok(())
    }

    #[tokio::test]
    async fn claude_uses_stdin_and_requires_an_exact_receipt_without_replaying() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = Arc::new(ClaudeCodeAdapter::with_home(root.to_path_buf()));
        install_fake(
            root,
            adapter.as_ref(),
            r"#!/usr/bin/env python3
import sys, json
args = sys.argv
assert '--fork-session' not in args and '--print' in args
assert args[args.index('--permission-mode')+1] == 'plan'
assert args[args.index('--tools')+1] == ''
sid = args[args.index('--resume')+1]
text = sys.stdin.read()
assert text not in args
with open('sent','a') as log: log.write(text)
print(json.dumps({'type':'result','subtype':'success','is_error':False,'session_id':'original'}))
",
        )?;
        let sessions = root.join(".claude/projects/test");
        fs::create_dir_all(&sessions)?;
        fs::write(
            sessions.join("original.jsonl"),
            serde_json::json!({
                "sessionId":"original", "cwd":root
            })
            .to_string(),
        )?;
        let (p, binding) = target(root, adapter.clone());
        let db = LocalStateStore::open(root.join("bridge.db"))?;
        db.set_runtime_session_id(p.room_id, p.id, "runtime")?;
        let text = "私密内容\n  --no-trim  ";
        let receipt = Receipt::new(&db, &p.id.to_string(), &p, text);
        assert_eq!(
            deliver(&binding, "missing", text, &receipt, || true).await,
            LocalHandoffStatus::Manual
        );
        for _ in 0..2 {
            assert_eq!(
                deliver(&binding, "original", text, &receipt, || true).await,
                LocalHandoffStatus::Delivered
            );
        }
        assert_eq!(fs::read_to_string(root.join("sent"))?, text);
        assert!(!root.join(".veon").exists());
        assert_eq!(
            db.get_runtime_session_id(p.room_id, p.id)?.as_deref(),
            Some("runtime")
        );
        assert_eq!(
            adapter.send_local_handoff(root, "mismatch", text).await,
            LocalHandoffStatus::Unconfirmed
        );
        Ok(())
    }
}

#[test]
fn an_identical_preview_requires_explicit_repeat_even_across_restarts() -> TestResult {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("handoff.db");
    let db = LocalStateStore::open(path.clone())?;
    let (p, _) = target(
        dir.path(),
        Arc::new(CodexAdapter::with_home(dir.path().to_path_buf())),
    );
    let owner = p.owner_user_id;
    let device = p.device_id.ok_or("no device")?;
    let preview = HandoffPreview {
        room_id: p.room_id,
        participant_id: p.id,
        expected_session_id: "original-secret".into(),
        source_ids: vec!["private-source".into()],
        text: "private-text".into(),
    };
    let key = preview.index_key(owner, device)?;
    let attempt = |replaces: Option<LocalReceipt>| {
        let id = ParticipantId::new().to_string();
        let mut receipt = Receipt::new(&db, &id, &p, &preview.text);
        receipt.preview = Some(PreviewClaim {
            key: key.clone(),
            request_id: id,
            replaces,
        });
        receipt
    };
    assert!(preview.latest(&db, owner, device)?.is_none());
    let first = attempt(None);
    assert!(first.reserve());
    let reopened = LocalStateStore::open(path)?;
    let last = || preview.latest(&reopened, owner, device);
    let unknown = last()?.ok_or("missing attempt")?;
    assert_eq!(unknown.status, LocalHandoffStatus::Unconfirmed);
    assert!(!attempt(None).reserve());
    assert_eq!(
        first.finish(LocalHandoffStatus::Delivered),
        LocalHandoffStatus::Delivered
    );
    assert_eq!(
        last()?.ok_or("missing result")?.status,
        LocalHandoffStatus::Delivered
    );
    assert!(!attempt(None).reserve());
    assert!(!attempt(Some(unknown.clone())).reserve());
    let delivered = last()?.ok_or("missing success")?;
    let next = attempt(Some(delivered.clone()));
    assert!(next.reserve());
    assert!(!attempt(Some(delivered.clone())).reserve());
    assert_eq!(
        next.finish(LocalHandoffStatus::Busy),
        LocalHandoffStatus::Busy
    );
    assert_eq!(
        last()?.ok_or("prior result lost")?.request_id,
        unknown.request_id
    );
    assert!(next.reserve());
    assert_eq!(
        next.finish(LocalHandoffStatus::Unconfirmed),
        LocalHandoffStatus::Unconfirmed
    );
    assert_ne!(
        last()?.ok_or("missing repeat")?.request_id,
        unknown.request_id
    );
    assert!(!attempt(Some(delivered)).reserve());

    assert!(preview.latest(&db, UserId::new(), device)?.is_none());
    assert!(preview.latest(&db, owner, DeviceId::new())?.is_none());
    let other = HandoffPreview {
        expected_session_id: "changed".into(),
        ..preview
    };
    assert!(other.latest(&db, owner, device)?.is_none());
    let stored: String = db.connect()?.query_row(
        "SELECT group_concat(key || value) FROM bridge_meta",
        [],
        |row| row.get(0),
    )?;
    for secret in ["private-source", "original-secret", "private-text"] {
        assert!(!stored.contains(secret));
    }
    Ok(())
}
