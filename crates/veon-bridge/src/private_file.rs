use std::io::{self, Write};
use std::path::Path;

use tempfile::NamedTempFile;

// Create the file with owner-only permissions on Unix before writing any secrets.
// Keep it beside its destination so publication never needs a cross-device copy.
fn stage(path: &Path, content: &str) -> io::Result<NamedTempFile> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut tmp = NamedTempFile::new_in(parent)?;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

pub(crate) fn replace(path: &Path, content: &str) -> io::Result<()> {
    stage(path, content)?.persist(path).map_err(|e| e.error)?;
    Ok(())
}

pub(crate) fn backup_once(path: &Path, content: &str) -> io::Result<()> {
    if path.try_exists()? {
        return Ok(());
    }
    match stage(path, content)?.persist_noclobber(path) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.error),
    }
}

#[cfg(test)]
mod tests {
    use crate::local_ipc::{DesktopIpcDescriptor, write_ipc_descriptor};
    use crate::{BridgeError, register_mcp_client};
    use std::fs;

    #[test]
    fn keeps_first_backup_and_protects_written_files() -> Result<(), BridgeError> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let descriptor = root.join("desktop-ipc.json");
        write_ipc_descriptor(
            &descriptor,
            &DesktopIpcDescriptor {
                port: 1,
                token: "local-test".into(),
                pid: 2,
            },
        )?;
        let claude = root.join(".claude.json");
        let codex = root.join(".codex/config.toml");
        fs::create_dir(root.join(".codex"))?;
        for (client, path, original) in [
            ("claude_code", &claude, r#"{"original":true}"#),
            ("codex", &codex, "original = true\n"),
        ] {
            fs::write(path, original)?;
            register_mcp_client(root, client, "first")?;
            register_mcp_client(root, client, "second")?;
            assert_eq!(
                fs::read_to_string(path.with_extension("veon.bak"))?,
                original
            );
            assert!(fs::read_to_string(path)?.contains("second"));
        }
        #[cfg(unix)]
        for path in [
            descriptor,
            claude.with_extension("veon.bak"),
            codex.with_extension("veon.bak"),
            claude,
            codex,
        ] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, 0o600);
        }
        Ok(())
    }
}
