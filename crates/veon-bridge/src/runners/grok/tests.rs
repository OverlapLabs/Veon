use super::*;
use uuid::Uuid;

#[test]
fn only_exact_cli_ids_may_resume() {
    for value in ["", "--resume", "last topic", "aabbccdd", "window-bad"] {
        assert!(Target::select(Some(value), SessionAttachMode::ContinueInPlace).is_err());
        assert!(Target::select(Some(value), SessionAttachMode::ForkNewSession).is_err());
    }
    let window = format!("window-{}", Uuid::now_v7());
    assert!(Target::select(Some(&window), SessionAttachMode::ContinueInPlace).is_err());
    assert!(matches!(
        Target::select(Some(&window), SessionAttachMode::ForkNewSession),
        Ok(Target::New(_))
    ));
}

#[cfg(unix)]
mod process {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    const ORIGINAL: &str = "01923f95-0ffc-7763-93c6-c63e19a449f8";
    const FORK: &str = "01923f95-0ffc-7763-93c6-c63e19a449f9";

    fn setup(root: &Path) -> Result<GrokBuildAdapter, std::io::Error> {
        let cli = root.join("grok");
        fs::write(
            &cli,
            r#"#!/bin/sh
set -eu
printf '%s\n' "$@" > args
cat > input
case "$1" in --resume|--session-id) id="$2";; *) exit 6;; esac
if [ "$3" = "--fork-session" ] && ! test -f same; then id=01923f95-0ffc-7763-93c6-c63e19a449f9; fi
if test -f loggedout; then echo 'Error: Not signed in PRIVATE' >&2; exit 1; fi
printf '{"type":"system","subtype":"init","session_id":"%s"}\n' "$id"
printf '{"type":"thinking","text":"PRIVATE","session_id":"%s"}\n' "$id"
printf '{"type":"tool_call","subtype":"completed","result":"PRIVATE","session_id":"%s"}\n' "$id"
if test -f switch; then id=01923f95-0ffc-7763-93c6-c63e19a449fa; fi
if test -f unfinished; then exit 0; fi
answer='checked'
if test -f secret; then answer='sk-proj-abcdefghijklmnopqrstuvwxyz123456'; fi
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]},"session_id":"%s"}\n' "$answer" "$id"
printf '{"type":"result","subtype":"success","is_error":false,"result":"PRIVATE","session_id":"%s"}\n' "$id"
"#,
        )?;
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700))?;
        let adapter = GrokBuildAdapter::with_home(root.to_owned());
        adapter.set_binary_override(Some(cli));
        Ok(adapter)
    }

    fn request() -> TurnStartPayload {
        TurnStartPayload {
            local_session_ref: Some(ORIGINAL.into()),
            attach_mode: SessionAttachMode::ForkNewSession,
            read_only: true,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn forks_then_continues_the_child_and_only_publishes_the_final_answer() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = setup(root)?;
        let (tx, mut rx) = mpsc::channel(8);
        let mut req = request();
        adapter
            .run_read_only_turn(&req, root, tx, CancellationToken::new())
            .await?;
        let args = fs::read_to_string(root.join("args"))?;
        assert!(args.starts_with(&format!("--resume\n{ORIGINAL}\n--fork-session\n")));
        assert!(!args.contains("--session-id"));
        for part in [
            "--sandbox\nread-only",
            "--tools\nread_file,grep,list_dir",
            "--deny\nMCPTool",
            "--disallowed-tools\nsearch_tool,use_tool",
            "--permission-mode\ndontAsk",
            "--no-subagents",
            "--disable-web-search",
            "-p\n-\n",
        ] {
            assert!(args.contains(part), "{part}");
        }
        assert!(
            matches!(rx.recv().await,Some(LocalTurnEvent::SessionBound{session_id}) if session_id==FORK)
        );
        assert!(
            matches!(rx.recv().await,Some(LocalTurnEvent::Done{content,session_id:Some(id),..}) if id==FORK && content=="checked")
        );
        assert_eq!(rx.recv().await, None);
        req.local_session_ref = Some(FORK.into());
        req.attach_mode = SessionAttachMode::ContinueInPlace;
        let (tx, _rx) = mpsc::channel(8);
        adapter
            .run_read_only_turn(&req, root, tx, CancellationToken::new())
            .await?;
        let args = fs::read_to_string(root.join("args"))?;
        assert!(args.starts_with(&format!("--resume\n{FORK}\n")));
        assert!(!args.contains("--fork-session"));
        Ok(())
    }

    #[tokio::test]
    async fn no_unverified_or_sensitive_result_reaches_the_room() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = setup(root)?;
        for mode in [
            "same",
            "switch",
            "secret",
            "loggedout",
            "unfinished",
            "cancel",
        ] {
            fs::write(root.join(mode), "")?;
            let (tx, mut rx) = mpsc::channel(8);
            let cancel = CancellationToken::new();
            if mode == "cancel" {
                cancel.cancel();
            }
            let err = adapter
                .run_read_only_turn(&request(), root, tx, cancel)
                .await
                .err()
                .ok_or("missing error")?;
            assert!(!err.to_string().contains("PRIVATE"));
            match mode {
                "secret" => assert!(matches!(err, BridgeError::SecretDetected { .. })),
                "loggedout" => assert!(err.to_string().contains("grok login")),
                "same" | "switch" => assert!(matches!(err, BridgeError::SessionNotFound(_))),
                "cancel" => assert!(matches!(err, BridgeError::Cancelled(_))),
                _ => {}
            }
            while let Some(event) = rx.recv().await {
                assert!(matches!(event, LocalTurnEvent::SessionBound { .. }));
            }
            fs::remove_file(root.join(mode))?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn private_check_forks_but_delivery_only_resumes_the_original() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let adapter = setup(root)?;
        let session = root.join(".grok/sessions/repo").join(ORIGINAL);
        fs::create_dir_all(&session)?;
        fs::write(
            session.join("summary.json"),
            serde_json::json!({"info":{"session_id":ORIGINAL,"cwd":root},"title":"Topic"})
                .to_string(),
        )?;
        assert_eq!(
            crate::private_check::draft_reply(
                &adapter,
                ORIGINAL,
                "review?",
                CancellationToken::new()
            )
            .await?,
            "checked"
        );
        assert!(fs::read_to_string(root.join("args"))?.contains("--fork-session"));
        let prompt = "--always-approve PRIVATE";
        assert_eq!(
            adapter.send_local_handoff(root, ORIGINAL, prompt).await,
            LocalHandoffStatus::Delivered
        );
        let args = fs::read_to_string(root.join("args"))?;
        assert!(args.starts_with(&format!("--resume\n{ORIGINAL}\n")));
        assert!(args.contains("--deny\nRead"));
        assert!(!args.contains("--fork-session") && !args.contains("PRIVATE"));
        assert_eq!(fs::read_to_string(root.join("input"))?, prompt);
        fs::write(root.join("switch"), "")?;
        assert_eq!(
            adapter.send_local_handoff(root, ORIGINAL, prompt).await,
            LocalHandoffStatus::Unconfirmed
        );
        Ok(())
    }
}
