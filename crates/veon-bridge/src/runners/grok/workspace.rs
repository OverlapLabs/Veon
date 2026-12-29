//! A chat without a project still needs a stable SDK working directory for resume.
use std::fs;
use std::path::{Path, PathBuf};

use crate::BridgeError;
use crate::runners::prompt::{build_turn_prompt, prepare_turn_prompt};
use veon_protocol::TurnStartPayload;

use super::GrokBuildAdapter;

const DISCUSSIONS: &str = "grok-discussions";

impl GrokBuildAdapter {
    pub fn mount_workspace(input: &str, session: Option<&str>) -> Result<PathBuf, BridgeError> {
        if input.trim().is_empty() && session.is_none() {
            let home = dirs::home_dir()
                .ok_or_else(|| BridgeError::Internal("找不到本机用户目录".into()))?;
            return create(&home);
        }
        let path = PathBuf::from(input);
        if path.is_absolute() && path.is_dir() {
            return Ok(path);
        }
        Err(BridgeError::SessionNotFound(
            "请为 Grok Build 指定本机已有目录的绝对路径".into(),
        ))
    }
}

fn create(home: &Path) -> Result<PathBuf, BridgeError> {
    let root = home.join(".veon").join(DISCUSSIONS);
    fs::create_dir_all(&root)?;
    if !root.symlink_metadata()?.is_dir() {
        return Err(BridgeError::Internal("无法创建群聊专用目录".into()));
    }
    let dir = tempfile::Builder::new().prefix("chat-").tempdir_in(root)?;
    Ok(dir.keep().canonicalize()?)
}

pub(super) fn chat_only(workspace: &Path) -> bool {
    workspace
        .parent()
        .is_some_and(|p| p.ends_with(Path::new(".veon").join(DISCUSSIONS)))
}

pub(super) fn prompt(req: &TurnStartPayload, workspace: &Path) -> Result<String, BridgeError> {
    if chat_only(workspace) {
        let mut text = build_turn_prompt(req);
        text.push_str("\nThis discussion has no project attached. Use only the group messages. No file tools or local images are available. Do not claim to have inspected them.");
        return Ok(text);
    }
    Ok(prepare_turn_prompt(req, workspace)?.prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_only_uses_a_new_empty_directory_and_disables_file_access() -> Result<(), BridgeError> {
        let home = tempfile::tempdir()?;
        let first = create(home.path())?;
        let second = create(home.path())?;
        assert_ne!(first, second);
        assert!(first.read_dir()?.next().is_none());
        assert!(chat_only(&first));
        assert!(chat_only(&second));
        assert!(!chat_only(home.path()));
        assert!(prompt(&TurnStartPayload::default(), &first)?.contains("no project attached"));
        assert!(GrokBuildAdapter::mount_workspace("", Some("window-id")).is_err());
        assert!(GrokBuildAdapter::mount_workspace("relative", None).is_err());
        Ok(())
    }
}
