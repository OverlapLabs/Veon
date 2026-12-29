use super::*;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn grant() -> Grant {
    Grant {
        key: "synthetic-browser-grant".into(),
        expires: Utc::now().timestamp_millis() + 60_000,
    }
}

#[test]
fn reloads_across_restarts_and_logout_only_removes_veon_grant() -> TestResult {
    let dir = tempfile::tempdir()?;
    let other = dir.path().join(".cursor/sdk/auth.json");
    fs::create_dir_all(other.parent().ok_or("no parent")?)?;
    fs::write(&other, "untouched")?;
    let browser = Browser::new(dir.path());
    assert!(browser.load().is_none());
    browser.save(&grant())?;
    let resumed = Browser::new(dir.path());
    assert!(resumed.load().is_some_and(|g| g.current()));
    let status = super::super::GrokSdkAccess::with_home(dir.path()).status();
    assert!(status.browser.browser_connected);
    assert_eq!(serde_json::to_value(&status)?["browser_connected"], true);
    assert!(status.authorized);
    assert!(!serde_json::to_string(&status)?.contains(&grant().key));
    resumed.logout()?;
    assert!(browser.load().is_none());
    assert_eq!(fs::read_to_string(other)?, "untouched");
    Ok(())
}

#[test]
fn never_uses_expired_or_corrupt_credentials() -> TestResult {
    let dir = tempfile::tempdir()?;
    let browser = Browser::new(dir.path());
    browser.save(&Grant {
        expires: 1,
        ..grant()
    })?;
    assert!(browser.load().is_some_and(|g| !g.current()));
    fs::write(browser.file(false)?, "not-json")?;
    assert!(browser.load().is_none());
    Ok(())
}

#[cfg(unix)]
mod process {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn helper(home: &Path, script: &str) -> std::io::Result<PathBuf> {
        let path = home.join("test-login");
        fs::write(
            &path,
            format!("#!/bin/sh\nset -eu\ntest \"$1\" = --login\n{script}\n"),
        )?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        Ok(path)
    }

    #[tokio::test]
    async fn persists_only_verified_helper_output_with_owner_only_permissions() -> TestResult {
        let home = tempfile::tempdir()?;
        let browser = Browser::new(home.path());
        let reply = serde_json::to_string(&grant())?;
        let success = helper(home.path(), &format!("echo '{reply}'"))?;
        browser.login(&success).await?;
        let file = browser.file(false)?;
        assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            file.parent()
                .ok_or("missing parent")?
                .metadata()?
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        for script in [
            "echo PRIVATE >&2; exit 1",
            "echo PRIVATE",
            "echo '{\"apiKey\":\"PRIVATE\",\"apiKeyExpiresAtMs\":1}'",
        ] {
            let err = browser
                .login(&helper(home.path(), script)?)
                .await
                .err()
                .ok_or("expected refusal")?;
            assert!(!err.to_string().contains("PRIVATE"));
            assert_eq!(browser.load().ok_or("lost grant")?.key, grant().key);
        }
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644))?;
        assert!(browser.load().is_none());
        fs::remove_file(&file)?;
        let other = home.path().join("other");
        fs::write(&other, reply)?;
        symlink(&other, &file)?;
        assert!(browser.load().is_none());
        browser.logout()?;
        assert!(other.exists());
        Ok(())
    }

    #[tokio::test]
    async fn cancel_and_logout_interrupt_waiting_login_and_reject_duplicate_requests() -> TestResult
    {
        let home = tempfile::tempdir()?;
        let browser = Browser::new(home.path());
        let command = helper(home.path(), "exec sleep 30")?;
        for logout in [false, true] {
            let first = browser.login(&command);
            tokio::pin!(first);
            tokio::select! {
                biased;
                _ = &mut first => return Err("login should wait".into()),
                () = tokio::task::yield_now() => {}
            }
            assert!(browser.login(&command).await.is_err());
            if logout {
                browser.logout()?;
            } else {
                browser.cancel();
            }
            let result = timeout(Duration::from_secs(2), first).await?;
            assert!(matches!(result, Err(BridgeError::Cancelled(_))));
            assert!(browser.load().is_none());
        }
        Ok(())
    }
}
